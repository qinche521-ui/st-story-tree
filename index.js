/**
 * SillyTavern 剧情分支树扩展插件 (Branch Tree Visualizer)
 * 纯本地存储、零外部 API、零额外 token 消耗
 * 兼容：PC / Android Chrome / iPad Safari
 */
(function () {
    'use strict';

    const EXT_NAME = 'st_branch_tree';
    const FAB_ID = 'bt-fab-btn';
    const OVERLAY_ID = 'bt-drawer-overlay';
    const DRAWER_ID = 'bt-drawer';
    const MODAL_ID = 'bt-modal-overlay';
    const MSG_BTN_CLASS = 'bt-msg-branch-btn';

    // 默认配置
    const DEFAULT_SETTINGS = {
        fabPos: { right: 16, bottom: 110 },
        trees: {}, // { [scopeKey]: { nodes: { [id]: BranchNode } } }
    };

    // 状态变量
    let isSwitching = false;
    let isDragging = false;
    let dragMoved = false;
    let domObserver = null;

    // ===========================
    // 1. SillyTavern 接口适配层
    // 如果你的酒馆版本接口名有变化，只需修改这里
    // ===========================
    function getCtx() {
        return typeof SillyTavern !== 'undefined' && SillyTavern.getContext
            ? SillyTavern.getContext()
            : null;
    }

    function getHeaders(ctx) {
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
            return ctx.getRequestHeaders();
        }
        return { 'Content-Type': 'application/json' };
    }

    function getSettings() {
        const ctx = getCtx();
        if (!ctx) return DEFAULT_SETTINGS;
        if (!ctx.extensionSettings) ctx.extensionSettings = {};
        if (!ctx.extensionSettings[EXT_NAME]) {
            ctx.extensionSettings[EXT_NAME] = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
        }
        const s = ctx.extensionSettings[EXT_NAME];
        if (!s.trees) s.trees = {};
        if (!s.fabPos) s.fabPos = { right: 16, bottom: 110 };
        return s;
    }

    function saveSettings() {
        const ctx = getCtx();
        if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
            ctx.saveSettingsDebounced();
        }
        // 双保险：同时备份一份到 localStorage 防止异常刷新丢失
        try {
            localStorage.setItem(EXT_NAME + '_backup', JSON.stringify(getSettings()));
        } catch (_) { /* ignore */ }
    }

    function getScopeInfo() {
        const ctx = getCtx();
        if (!ctx) return null;

        if (ctx.groupId) {
            return {
                isGroup: true,
                scopeKey: `group:${ctx.groupId}`,
                groupId: ctx.groupId,
                characterId: null,
                avatarUrl: null,
                chatFile: ctx.chatId || '',
            };
        }

        if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characters?.[ctx.characterId]) {
            const char = ctx.characters[ctx.characterId];
            return {
                isGroup: false,
                scopeKey: `char:${char.avatar}`,
                groupId: null,
                characterId: ctx.characterId,
                avatarUrl: char.avatar,
                charName: char.name || 'Character',
                chatFile: ctx.chatId || '',
            };
        }

        return null;
    }

    function uid() {
        return 'bt_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    }

    function formatTime(ts) {
        const d = new Date(ts);
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        const h = String(d.getHours()).padStart(2, '0');
        const min = String(d.getMinutes()).padStart(2, '0');
        return `${m}-${day} ${h}:${min}`;
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function toast(msg, type = 'info') {
        if (window.toastr && typeof window.toastr[type] === 'function') {
            window.toastr[type](msg);
            return;
        }
        let el = document.getElementById('bt-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'bt-toast';
            document.body.appendChild(el);
        }
        el.textContent = msg;
        el.className = `bt-toast show ${type}`;
        clearTimeout(el._t);
        el._t = setTimeout(() => el.classList.remove('show'), 2600);
    }

    // ===========================
    // 2. 分支树数据结构管理 (branch_tree)
    // 每个节点: { id, chatFile, label, parentId, forkMesId, createdAt }
    // ===========================
    function ensureCurrentTree() {
        const scope = getScopeInfo();
        if (!scope || !scope.chatFile) return null;

        const settings = getSettings();
        if (!settings.trees[scope.scopeKey]) {
            settings.trees[scope.scopeKey] = { nodes: {} };
        }
        const tree = settings.trees[scope.scopeKey];
        if (!tree.nodes) tree.nodes = {};

        // 确保当前存档在树中有对应节点（没有则作为根节点登记）
        let currentNode = Object.values(tree.nodes).find(n => n.chatFile === scope.chatFile);
        if (!currentNode) {
            const id = uid();
            currentNode = {
                id,
                chatFile: scope.chatFile,
                label: scope.chatFile.replace(/\.jsonl$/i, '').slice(-24) || '主线',
                parentId: null,
                forkMesId: null,
                createdAt: Date.now(),
            };
            tree.nodes[id] = currentNode;
            saveSettings();
        }

        return { scope, tree, currentNode };
    }

    function getChildren(tree, parentId) {
        return Object.values(tree.nodes)
            .filter(n => n.parentId === parentId)
            .sort((a, b) => a.createdAt - b.createdAt);
    }

    function getProtectedForkFloors(tree, nodeId) {
        const children = getChildren(tree, nodeId);
        return children
            .map(c => Number(c.forkMesId))
            .filter(v => Number.isFinite(v) && v >= 0);
    }

    // ===========================
    // 3. 创建新分支存档（调用酒馆原生保存接口）
    // ===========================
    async function saveNewChatFile(scope, mesIndex, newChatName) {
        const ctx = getCtx();
        if (!ctx || !Array.isArray(ctx.chat)) {
            throw new Error('无法读取当前聊天记录');
        }

        const slicedChat = ctx.chat.slice(0, mesIndex + 1);
        const metadata = Object.assign({}, ctx.chatMetadata || {});

        if (scope.isGroup) {
            // 群组聊天保存接口
            const res = await fetch('/api/chats/group/save', {
                method: 'POST',
                headers: getHeaders(ctx),
                body: JSON.stringify({
                    id: scope.groupId,
                    chat: slicedChat,
                    chat_id: newChatName,
                    metadata,
                }),
            });
            if (!res.ok) throw new Error(`群组存档保存失败 (HTTP ${res.status})`);
            return newChatName;
        } else {
            // 单人角色聊天保存接口
            // 第一条通常是酒馆 chat header
            const header = {
                user_name: ctx.name1 || 'User',
                character_name: scope.charName || 'Character',
                create_date: new Date().toISOString(),
                chat_metadata: metadata,
            };
            const payloadChat = [header, ...slicedChat];

            const res = await fetch('/api/chats/save', {
                method: 'POST',
                headers: getHeaders(ctx),
                body: JSON.stringify({
                    ch_name: scope.charName,
                    file_name: newChatName,
                    chat: payloadChat,
                    avatar_url: scope.avatarUrl,
                }),
            });
            if (!res.ok) throw new Error(`存档保存失败 (HTTP ${res.status})`);
            return newChatName;
        }
    }

    async function switchToNode(node, scrollToFork = true) {
        const ctx = getCtx();
        const scope = getScopeInfo();
        if (!ctx || !scope || !node) return;
        if (isSwitching) return;

        isSwitching = true;
        try {
            if (scope.chatFile !== node.chatFile) {
                if (scope.isGroup) {
                    if (typeof ctx.openGroupChat !== 'function') {
                        throw new Error('当前酒馆版本缺少 openGroupChat 接口');
                    }
                    await ctx.openGroupChat(scope.groupId, node.chatFile);
                } else {
                    if (typeof ctx.openCharacterChat !== 'function') {
                        throw new Error('当前酒馆版本缺少 openCharacterChat 接口');
                    }
                    await ctx.openCharacterChat(node.chatFile);
                }
            }

            closeDrawer();
            toast(`已切换至：${node.label}`, 'success');

            if (scrollToFork && node.forkMesId !== null && node.forkMesId !== undefined) {
                setTimeout(() => scrollToMessage(node.forkMesId), 350);
            }
        } catch (err) {
            console.error(`[${EXT_NAME}] 切线失败:`, err);
            toast(`切线失败：${err.message}`, 'error');
        } finally {
            isSwitching = false;
        }
    }

    function scrollToMessage(mesId) {
        const el = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('bt-floor-highlight');
        setTimeout(() => el.classList.remove('bt-floor-highlight'), 2200);
    }

    // ===========================
    // 4. 轻巧自定义弹窗（替代难看的原生 prompt/confirm）
    // ===========================
    function openModal({ title, desc = '', inputValue = null, placeholder = '', confirmText = '确定', danger = false }) {
        return new Promise((resolve) => {
            closeModal();

            const overlay = document.createElement('div');
            overlay.id = MODAL_ID;
            overlay.innerHTML = `
                <div class="bt-modal-card" role="dialog" aria-modal="true">
                    <div class="bt-modal-title">${escapeHtml(title)}</div>
                    ${desc ? `<div class="bt-modal-desc">${escapeHtml(desc)}</div>` : ''}
                    ${inputValue !== null ? `<input id="bt-modal-input" class="bt-modal-input" type="text" value="${escapeHtml(inputValue)}" placeholder="${escapeHtml(placeholder)}" maxlength="40" />` : ''}
                    <div class="bt-modal-actions">
                        <button type="button" class="bt-btn bt-btn-ghost" data-act="cancel">取消</button>
                        <button type="button" class="bt-btn ${danger ? 'bt-btn-danger' : 'bt-btn-primary'}" data-act="ok">${escapeHtml(confirmText)}</button>
                    </div>
                </div>
            `;
            document.body.appendChild(overlay);

            const input = overlay.querySelector('#bt-modal-input');
            const finish = (val) => {
                overlay.remove();
                resolve(val);
            };

            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) finish(null);
            });
            overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(null));
            overlay.querySelector('[data-act="ok"]').addEventListener('click', () => {
                finish(input ? input.value.trim() : true);
            });

            if (input) {
                setTimeout(() => {
                    input.focus();
                    input.select();
                }, 40);
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') finish(input.value.trim());
                    if (e.key === 'Escape') finish(null);
                });
            }
        });
    }

    function closeModal() {
        const old = document.getElementById(MODAL_ID);
        if (old) old.remove();
    }

    // ===========================
    // 5. 新建分支核心流程
    // ===========================
    async function triggerCreateBranch(mesId = null) {
        const ctx = getCtx();
        const state = ensureCurrentTree();
        if (!ctx || !state) {
            toast('请先打开一个角色或群组对话', 'warning');
            return;
        }
        if (!Array.isArray(ctx.chat) || ctx.chat.length === 0) {
            toast('当前对话为空，无法创建分支', 'warning');
            return;
        }

        const targetMesId = mesId !== null && Number.isFinite(Number(mesId))
            ? Number(mesId)
            : ctx.chat.length - 1;

        const label = await openModal({
            title: '新建剧情分支',
            desc: `将在第 #${targetMesId} 楼创建独立存档并挂载为当前节点的子支线`,
            inputValue: '',
            placeholder: '例如：分手线 / 和好线 / 坦白局',
            confirmText: '创建分支',
        });

        if (label === null) return; // 用户取消
        const finalLabel = label || `分支 #${targetMesId}`;

        // 生成安全且唯一的酒馆存档文件名
        const safeTime = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const safeSlug = finalLabel.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 16) || 'branch';
        const baseName = state.scope.charName ? `${state.scope.charName} - ` : '';
        const newChatFile = `${baseName}${safeSlug}_${safeTime}`;

        try {
            await saveNewChatFile(state.scope, targetMesId, newChatFile);

            const newNode = {
                id: uid(),
                chatFile: newChatFile,
                label: finalLabel,
                parentId: state.currentNode.id,
                forkMesId: targetMesId,
                createdAt: Date.now(),
            };
            state.tree.nodes[newNode.id] = newNode;
            saveSettings();

            renderDrawerContent();
            toast(`分支「${finalLabel}」已创建`, 'success');

            const jump = await openModal({
                title: '分支创建成功',
                desc: `是否立即切换到新支线「${finalLabel}」？`,
                confirmText: '立即切换',
            });
            if (jump) {
                await switchToNode(newNode, true);
            }
        } catch (err) {
            console.error(`[${EXT_NAME}] 创建分支失败:`, err);
            toast(`创建分支失败：${err.message}`, 'error');
        }
    }

    // ===========================
    // 6. 可视化树状图布局与 HTML+SVG 渲染
    // ===========================
    function computeTreeLayout(tree) {
        const nodes = Object.values(tree.nodes);
        const nodeMap = tree.nodes;
        const roots = nodes.filter(n => !n.parentId || !nodeMap[n.parentId])
            .sort((a, b) => a.createdAt - b.createdAt);

        const ROW_H = 74;
        const COL_W = 28;
        const LEFT_PAD = 18;
        const TOP_PAD = 16;

        const ordered = [];
        const visited = new Set();

        function dfs(node, depth) {
            if (!node || visited.has(node.id)) return;
            visited.add(node.id);
            const row = ordered.length;
            ordered.push({
                node,
                depth,
                row,
                x: LEFT_PAD + depth * COL_W,
                y: TOP_PAD + row * ROW_H,
            });
            const children = getChildren(tree, node.id);
            for (const c of children) {
                dfs(c, depth + 1);
            }
        }

        roots.forEach(r => dfs(r, 0));
        // 兜底防孤儿节点
        nodes.forEach(n => {
            if (!visited.has(n.id)) dfs(n, 0);
        });

        const posMap = {};
        ordered.forEach(item => { posMap[item.node.id] = item; });

        const maxDepth = ordered.reduce((m, i) => Math.max(m, i.depth), 0);
        const width = Math.max(300, LEFT_PAD + maxDepth * COL_W + 250);
        const height = Math.max(120, TOP_PAD + ordered.length * ROW_H + 16);

        return { ordered, posMap, width, height, ROW_H };
    }

    function renderDrawerContent() {
        const body = document.getElementById('bt-drawer-body');
        if (!body) return;

        const state = ensureCurrentTree();
        if (!state) {
            body.innerHTML = `<div class="bt-empty">请先打开一个角色或群组聊天后再查看分支树</div>`;
            return;
        }

        const { tree, currentNode } = state;
        const { ordered, posMap, width, height } = computeTreeLayout(tree);

        // 生成 SVG 贝塞尔连线
        const paths = [];
        for (const item of ordered) {
            const pId = item.node.parentId;
            if (pId && posMap[pId]) {
                const parent = posMap[pId];
                const x1 = parent.x + 8;
                const y1 = parent.y + 34;
                const x2 = item.x - 4;
                const y2 = item.y + 24;
                const isCurrentPath = item.node.id === currentNode.id;
                paths.push(
                    `<path d="M ${x1} ${y1} L ${x1} ${y2} Q ${x1} ${y2} ${x2} ${y2}" class="bt-edge ${isCurrentPath ? 'is-active' : ''}" />`
                );
            }
        }

        // 生成节点卡片 HTML
        const cardsHtml = ordered.map(item => {
            const n = item.node;
            const isCurrent = n.id === currentNode.id;
            const children = getChildren(tree, n.id);
            const isLeaf = children.length === 0;
            const forkTag = n.forkMesId !== null && n.forkMesId !== undefined
                ? `分叉 #${n.forkMesId}楼`
                : '主线根';

            return `
                <div class="bt-node-card ${isCurrent ? 'is-current' : ''}"
                     data-id="${escapeHtml(n.id)}"
                     style="left:${item.x}px; top:${item.y}px; width:calc(100% - ${item.x + 12}px); min-width:210px;">
                    <div class="bt-node-main" data-act="switch">
                        <div class="bt-node-title-row">
                            <span class="bt-node-dot"></span>
                            <span class="bt-node-label">${escapeHtml(n.label)}</span>
                            ${isCurrent ? `<span class="bt-badge">当前</span>` : ''}
                        </div>
                        <div class="bt-node-meta">
                            <span>${forkTag}</span>
                            <span>·</span>
                            <span>${formatTime(n.createdAt)}</span>
                        </div>
                    </div>
                    <div class="bt-node-ops">
                        <button type="button" class="bt-icon-btn" data-act="rename" title="重命名">改</button>
                        ${isLeaf && !isCurrent
                            ? `<button type="button" class="bt-icon-btn danger" data-act="delete" title="移除节点">删</button>`
                            : ''}
                    </div>
                </div>
            `;
        }).join('');

        body.innerHTML = `
            <div class="bt-tree-canvas" style="width:${width}px; min-width:100%; height:${height}px;">
                <svg class="bt-tree-svg" width="${width}" height="${height}">${paths.join('')}</svg>
                ${cardsHtml}
            </div>
        `;

        // 绑定节点事件
        body.querySelectorAll('.bt-node-card').forEach(card => {
            const nodeId = card.dataset.id;
            const node = tree.nodes[nodeId];
            if (!node) return;

            card.querySelector('[data-act="switch"]')?.addEventListener('click', () => {
                switchToNode(node, true);
            });

            card.querySelector('[data-act="rename"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const newLabel = await openModal({
                    title: '重命名支线标签',
                    inputValue: node.label,
                    placeholder: '输入新的支线名称',
                    confirmText: '保存',
                });
                if (newLabel) {
                    node.label = newLabel;
                    saveSettings();
                    renderDrawerContent();
                }
            });

            card.querySelector('[data-act="delete"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const ok = await openModal({
                    title: '移除支线节点',
                    desc: `确定从分支树中移除「${node.label}」吗？\n（仅移除树记录，不会删除酒馆原始聊天存档文件，如需彻底清理请到酒馆存档列表手动删除）`,
                    confirmText: '确认移除',
                    danger: true,
                });
                if (ok) {
                    delete tree.nodes[nodeId];
                    saveSettings();
                    renderDrawerContent();
                    toast('已从分支树移除该节点', 'info');
                }
            });
        });
    }

    // ===========================
    // 7. 悬浮圆点、抽屉 UI 与触控拖拽
    // ===========================
    function createUI() {
        if (!document.getElementById(FAB_ID)) {
            const fab = document.createElement('button');
            fab.id = FAB_ID;
            fab.type = 'button';
            fab.title = '打开剧情分支树';
            fab.setAttribute('aria-label', '打开剧情分支树');
            fab.innerHTML = `
                <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <circle cx="6" cy="6" r="2.5"></circle>
                    <circle cx="6" cy="18" r="2.5"></circle>
                    <circle cx="18" cy="12" r="2.5"></circle>
                    <path d="M6 8.5v7"></path>
                    <path d="M8.5 6H12a3 3 0 0 1 3 3v0a3 3 0 0 0 .5 1.8"></path>
                </svg>
            `;
            const settings = getSettings();
            fab.style.right = `${settings.fabPos.right}px`;
            fab.style.bottom = `${settings.fabPos.bottom}px`;
            document.body.appendChild(fab);
            bindFabDrag(fab);
        }

        if (!document.getElementById(OVERLAY_ID)) {
            const overlay = document.createElement('div');
            overlay.id = OVERLAY_ID;
            overlay.innerHTML = `
                <aside id="${DRAWER_ID}" role="dialog" aria-label="剧情分支树">
                    <div class="bt-drawer-header">
                        <div class="bt-drawer-title">剧情分支树</div>
                        <div class="bt-drawer-header-actions">
                            <button type="button" class="bt-btn bt-btn-primary bt-btn-sm" id="bt-btn-new-here">＋ 新建分支</button>
                            <button type="button" class="bt-close-btn" id="bt-btn-close" aria-label="关闭">×</button>
                        </div>
                    </div>
                    <div id="bt-drawer-body" class="bt-drawer-body"></div>
                    <div class="bt-drawer-footer">
                        点击节点即可秒切存档并定位到分叉楼层 · 仅本地存储
                    </div>
                </aside>
            `;
            document.body.appendChild(overlay);

            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) closeDrawer();
            });
            overlay.querySelector('#bt-btn-close').addEventListener('click', closeDrawer);
            overlay.querySelector('#bt-btn-new-here').addEventListener('click', () => triggerCreateBranch(null));
        }
    }

    function bindFabDrag(fab) {
        let startX = 0, startY = 0, startRight = 16, startBottom = 110;

        const onStart = (clientX, clientY) => {
            isDragging = true;
            dragMoved = false;
            startX = clientX;
            startY = clientY;
            startRight = parseFloat(fab.style.right) || 16;
            startBottom = parseFloat(fab.style.bottom) || 110;
            fab.classList.add('is-dragging');
        };

        const onMove = (clientX, clientY) => {
            if (!isDragging) return;
            const dx = startX - clientX;
            const dy = startY - clientY;
            if (Math.abs(dx) > 5 || Math.abs(dy) > 5) dragMoved = true;
            const maxR = Math.max(12, window.innerWidth - 56);
            const maxB = Math.max(12, window.innerHeight - 56);
            fab.style.right = `${Math.min(maxR, Math.max(8, startRight + dx))}px`;
            fab.style.bottom = `${Math.min(maxB, Math.max(8, startBottom + dy))}px`;
        };

        const onEnd = () => {
            if (!isDragging) return;
            isDragging = false;
            fab.classList.remove('is-dragging');
            if (dragMoved) {
                const s = getSettings();
                s.fabPos = {
                    right: Math.round(parseFloat(fab.style.right) || 16),
                    bottom: Math.round(parseFloat(fab.style.bottom) || 110),
                };
                saveSettings();
            } else {
                openDrawer();
            }
        };

        fab.addEventListener('pointerdown', (e) => {
            fab.setPointerCapture?.(e.pointerId);
            onStart(e.clientX, e.clientY);
        });
        fab.addEventListener('pointermove', (e) => onMove(e.clientX, e.clientY));
        fab.addEventListener('pointerup', onEnd);
        fab.addEventListener('pointercancel', onEnd);
    }

    function openDrawer() {
        const overlay = document.getElementById(OVERLAY_ID);
        if (!overlay) return;
        renderDrawerContent();
        overlay.classList.add('is-open');
    }

    function closeDrawer() {
        const overlay = document.getElementById(OVERLAY_ID);
        if (overlay) overlay.classList.remove('is-open');
    }

    // ===========================
    // 8. 消息楼层注入「新建分支」按钮 + 母线防误删保护
    // ===========================
    function injectBranchButtons() {
        const mesList = document.querySelectorAll('#chat .mes');
        mesList.forEach(mes => {
            const buttonsBar = mes.querySelector('.mes_buttons');
            if (!buttonsBar || buttonsBar.querySelector(`.${MSG_BTN_CLASS}`)) return;

            const btn = document.createElement('div');
            btn.className = `mes_button ${MSG_BTN_CLASS} fa-solid fa-code-branch`;
            btn.title = '从此楼新建剧情分支';
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const mesId = Number(mes.getAttribute('mesid'));
                triggerCreateBranch(Number.isFinite(mesId) ? mesId : null);
            });
            buttonsBar.appendChild(btn);
        });
    }

    function setupForkFloorGuard() {
        // 拦截编辑 / 删除按钮的捕获阶段点击，若为其他支线的分叉楼层则弹窗二次确认
        document.addEventListener('click', async (e) => {
            const target = e.target.closest('.mes_edit, .mes_delete, .edit_delete');
            if (!target) return;
            if (target.dataset.btBypass === '1') {
                delete target.dataset.btBypass;
                return;
            }

            const mes = target.closest('#chat .mes');
            if (!mes) return;
            const mesId = Number(mes.getAttribute('mesid'));
            if (!Number.isFinite(mesId)) return;

            const state = ensureCurrentTree();
            if (!state) return;
            const protectedFloors = getProtectedForkFloors(state.tree, state.currentNode.id);
            if (!protectedFloors.includes(mesId)) return;

            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();

            const ok = await openModal({
                title: '母线分叉楼层保护',
                desc: `第 #${mesId} 楼是其他支线的分叉起点。\n修改或删除该楼层不会自动影响已独立保存的子存档，但会导致母线与分支树记录不一致。确定继续吗？`,
                confirmText: '仍要操作',
                danger: true,
            });
            if (ok) {
                target.dataset.btBypass = '1';
                target.click();
            }
        }, true);
    }

    // ===========================
    // 9. 初始化
    // ===========================
    function init() {
        const ctx = getCtx();
        if (!ctx) {
            setTimeout(init, 600);
            return;
        }

        createUI();
        injectBranchButtons();
        setupForkFloorGuard();

        // 监听酒馆事件
        if (ctx.eventSource && ctx.event_types) {
            const { eventSource, event_types } = ctx;
            const refresh = () => {
                setTimeout(() => {
                    injectBranchButtons();
                    if (document.getElementById(OVERLAY_ID)?.classList.contains('is-open')) {
                        renderDrawerContent();
                    }
                }, 150);
            };

            if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, refresh);
            if (event_types.CHARACTER_MESSAGE_RENDERED) eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, refresh);
            if (event_types.USER_MESSAGE_RENDERED) eventSource.on(event_types.USER_MESSAGE_RENDERED, refresh);
        }

        // DOM 监听兜底（确保滚动加载或切换楼层时按钮始终存在）
        const chatEl = document.getElementById('chat');
        if (chatEl && !domObserver) {
            domObserver = new MutationObserver(() => injectBranchButtons());
            domObserver.// 监听酒馆事件(if (ctx.eventSource && ctx.event_types) {, { const { eventSource, event_types } = ctx;: const refresh = () => {, setTimeout(() => {: if (document.getElementById(OVERLAY_ID)?.classList.contains('is-open')) { });
        }

        }, 150);.if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, refresh);(`[if (event_types.CHARACTER_MESSAGE_RENDERED) eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, refresh);EXT_NAME}if (event_types.USER_MESSAGE_RENDERED) eventSource.on(event_types.USER_MESSAGE_RENDERED, refresh););
    }

// DOM 监听兜底（确保滚动加载或切换楼层时按钮始终存在） (const chatEl = document.getElementById('chat');.if (chatEl && !domObserver) { === 'loading') {
domObserver = new MutationObserver(() => injectBranchButtons());.domObserver.observe(chatEl, { childList: true, subtree: false });('DOMContentLoaded', () => console.log(`[${EXT_NAME}] 剧情分支树插件已加载`);(if (document.readyState === 'loading') {, 500));
} document.addEventListener('DOMContentLoaded', () => setTimeout(init, 500)); {
} else {(setTimeout(init, 500);, 500);
    }
})();
