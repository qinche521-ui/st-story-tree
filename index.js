/**
 * SillyTavern 剧情分支树扩展插件 (st-story-tree)
 * 纯本地存储、零外部 API、零额外 token 消耗、保留原有 branch_tree 数据结构
 * 兼容：PC / Android Chrome / iPad Safari
 */
(function () {
    'use strict';

    const EXT_NAME = 'st_branch_tree';
    const REPO_DIR_NAME = 'st-story-tree';
    const BG_IMAGE_NAME = 'mmexport1798649939592.jpg';

    const FAB_ID = 'bt-fab-btn';
    const OVERLAY_ID = 'bt-drawer-overlay';
    const DRAWER_ID = 'bt-drawer';
    const MODAL_ID = 'bt-modal-overlay';
    const MSG_BTN_CLASS = 'bt-msg-branch-btn';

    const SCRIPT_SRC = (function () {
        if (document.currentScript && document.currentScript.src) {
            return document.currentScript.src;
        }
        const scripts = Array.from(document.querySelectorAll('script[src]'));
        const hit = scripts.find(s => s.src.includes(`/${REPO_DIR_NAME}/index.js`));
        return hit ? hit.src : '';
    })();

    const DEFAULT_SETTINGS = {
        fabPos: { right: 16, bottom: 110 },
        trees: {}, // { [scopeKey]: { nodes: { [id]: BranchNode } } }
    };

    let isSwitching = false;
    let isDragging = false;
    let dragMoved = false;
    let domObserver = null;
    let longPressTimer = null;

    // ===========================
    // 1. SillyTavern 接口适配层与本地资源路径
    // ===========================
    function getCtx() {
        return typeof SillyTavern !== 'undefined' && SillyTavern.getContext
            ? SillyTavern.getContext()
            : null;
    }

    function getExtensionBaseUrl() {
        if (SCRIPT_SRC) {
            try {
                return new URL('.', SCRIPT_SRC).href;
            } catch (_) { /* ignore */ }
        }
        return `/scripts/extensions/third-party/${REPO_DIR_NAME}/`;
    }

    function getWillowImageUrl() {
        return `${getExtensionBaseUrl()}${BG_IMAGE_NAME}`;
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

    function getOrderedNodesByCreation(tree) {
        const nodes = Object.values(tree.nodes || {});
        const nodeMap = tree.nodes || {};
        const roots = nodes
            .filter(n => !n.parentId || !nodeMap[n.parentId])
            .sort((a, b) => a.createdAt - b.createdAt);

        const ordered = [];
        const visited = new Set();

        function walk(node) {
            if (!node || visited.has(node.id)) return;
            visited.add(node.id);
            ordered.push(node);
            const children = getChildren(tree, node.id);
            for (const c of children) {
                walk(c);
            }
        }

        roots.forEach(r => walk(r));
        nodes
            .filter(n => !visited.has(n.id))
            .sort((a, b) => a.createdAt - b.createdAt)
            .forEach(n => walk(n));

        return ordered;
    }

    // ===========================
    // 3. 创建新分支存档与切线跳转
    // ===========================
    async function saveNewChatFile(scope, mesIndex, newChatName) {
        const ctx = getCtx();
        if (!ctx || !Array.isArray(ctx.chat)) {
            throw new Error('无法读取当前聊天记录');
        }

        const slicedChat = ctx.chat.slice(0, mesIndex + 1);
        const metadata = Object.assign({}, ctx.chatMetadata || {});

        if (scope.isGroup) {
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
            toast(`已切至「${node.label}」`, 'success');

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
    // 4. 深暗微光弹窗（统一风格）
    // ===========================
    function openModal({ title, desc = '', inputValue = null, placeholder = '', confirmText = '确定', danger = false }) {
        return new Promise((resolve) => {
            closeModal();

            const overlay = document.createElement('div');
            overlay.id = MODAL_ID;
            overlay.innerHTML = `
                <div class="bt-modal-card" role="dialog" aria-modal="true">
                    <div class="bt-modal-glow-line"></div>
                    <div class="bt-modal-title">${escapeHtml(title)}</div>
                    ${desc ? `<div class="bt-modal-desc">${escapeHtml(desc)}</div>` : ''}
                    ${inputValue !== null ? `
                        <div class="bt-modal-input-wrap">
                            <input id="bt-modal-input" class="bt-modal-input" type="text" value="${escapeHtml(inputValue)}" placeholder="${escapeHtml(placeholder)}" maxlength="40" autocomplete="off" />
                        </div>
                    ` : ''}
                    <div class="bt-modal-actions">
                        <button type="button" class="bt-btn bt-btn-ghost" data-act="cancel">取消</button>
                        <button type="button" class="bt-btn ${danger ? 'bt-btn-danger' : 'bt-btn-luminous'}" data-act="ok">${escapeHtml(confirmText)}</button>
                    </div>
                </div>
            `;
            document.body.appendChild(overlay);
            requestAnimationFrame(() => overlay.classList.add('is-open'));

            const input = overlay.querySelector('#bt-modal-input');
            const finish = (val) => {
                overlay.classList.remove('is-open');
                setTimeout(() => overlay.remove(), 170);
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
                }, 60);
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
            desc: `第 #${targetMesId} 楼 · 生成独立存档并垂挂于柳枝`,
            inputValue: '',
            placeholder: '输入分支名称，如：分手线 / 和好线',
            confirmText: '生成分支',
        });

        if (label === null) return;
        const finalLabel = label || `分支 #${targetMesId}`;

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
            toast(`已垂挂「${finalLabel}」`, 'success');

            const jump = await openModal({
                title: '分支已生成',
                desc: `是否立即切换到「${finalLabel}」？`,
                confirmText: '立即前往',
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
    // 6. 柳枝底图 + 微光绸签渲染
    // ===========================
    function renderDrawerContent() {
        const body = document.getElementById('bt-drawer-body');
        if (!body) return;

        const state = ensureCurrentTree();
        if (!state) {
            body.innerHTML = `<div class="bt-empty">请先打开一个角色或群组聊天</div>`;
            return;
        }

        const { tree, currentNode } = state;
        const ordered = getOrderedNodesByCreation(tree);
        const imgUrl = escapeHtml(getWillowImageUrl());

        // 错落垂挂参数（按创建顺序排布，贴合柳枝飘落感）
        const dropOffsets = [10, 34, 18, 42, 14, 38, 24, 46];
        const cordHeights = [26, 42, 32, 48, 28, 44, 36, 50];

        const ribbonsHtml = ordered.map((node, idx) => {
            const isCurrent = node.id === currentNode.id;
            const children = getChildren(tree, node.id);
            const isLeaf = children.length === 0;
            const dropY = dropOffsets[idx % dropOffsets.length];
            const cordH = cordHeights[idx % cordHeights.length];
            const swayDelay = ((idx * 0.55) % 3.2).toFixed(2);
            const tilt = ((idx % 3) - 1) * 1.4;

            const butterflyBadge = isCurrent ? `
                <span class="bt-butterfly-mark" aria-hidden="true">
                    <svg viewBox="0 0 24 20" width="16" height="14" fill="none">
                        <path d="M12 10C9.5 4.2 3.2 3.5 2.6 8.2C2.2 11.4 6.2 12.8 12 11.2Z" fill="rgba(165, 243, 252, 0.85)" />
                        <path d="M12 10C14.5 4.2 20.8 3.5 21.4 8.2C21.8 11.4 17.8 12.8 12 11.2Z" fill="rgba(165, 243, 252, 0.85)" />
                        <path d="M12 11.2C9.2 12.6 6.4 16.4 8.8 17.8C10.5 18.7 11.6 15.6 12 12.2Z" fill="rgba(255, 196, 212, 0.78)" />
                        <path d="M12 11.2C14.8 12.6 17.6 16.4 15.2 17.8C13.5 18.7 12.4 15.6 12 12.2Z" fill="rgba(255, 196, 212, 0.78)" />
                        <line x1="12" y1="6.5" x2="12" y2="17.5" stroke="#fff" stroke-width="1.2" stroke-linecap="round" />
                    </svg>
                </span>
            ` : '';

            return `
                <div class="bt-ribbon-slot ${isCurrent ? 'is-current' : ''}"
                     data-id="${escapeHtml(node.id)}"
                     style="--bt-drop:${dropY}px; --bt-delay:-${swayDelay}s; --bt-tilt:${tilt}deg;">
                    <div class="bt-silk-thread" style="height:${cordH}px;"></div>
                    <div class="bt-silk-ribbon" role="button" tabindex="0" aria-label="切换到分支 ${escapeHtml(node.label)}">
                        ${butterflyBadge}
                        <span class="bt-ribbon-label">${escapeHtml(node.label)}</span>
                        <span class="bt-ribbon-ops">
                            <button type="button" class="bt-micro-btn" data-act="rename" title="重命名" aria-label="重命名">✎</button>
                            ${isLeaf && !isCurrent
                                ? `<button type="button" class="bt-micro-btn danger" data-act="delete" title="移除末梢" aria-label="移除末梢">×</button>`
                                : ''}
                        </span>
                    </div>
                </div>
            `;
        }).join('');

        body.innerHTML = `
            <div class="bt-willow-stage">
                <div class="bt-willow-bg" style="background-image:url('${imgUrl}');"></div>
                <div class="bt-willow-vignette"></div>
                <div class="bt-ribbon-field">
                    ${ribbonsHtml}
                </div>
            </div>
        `;

        // 绑定切线、长按显隐操作钮、重命名与末梢防误删
        body.querySelectorAll('.bt-ribbon-slot').forEach(slot => {
            const nodeId = slot.dataset.id;
            const node = tree.nodes[nodeId];
            if (!node) return;
            const ribbon = slot.querySelector('.bt-silk-ribbon');

            const startLongPress = () => {
                clearTimeout(longPressTimer);
                longPressTimer = setTimeout(() => {
                    body.querySelectorAll('.bt-ribbon-slot.is-revealed').forEach(el => {
                        if (el !== slot) el.classList.remove('is-revealed');
                    });
                    slot.classList.toggle('is-revealed');
                }, 460);
            };
            const cancelLongPress = () => clearTimeout(longPressTimer);

            ribbon?.addEventListener('pointerdown', startLongPress);
            ribbon?.addEventListener('pointerup', cancelLongPress);
            ribbon?.addEventListener('pointercancel', cancelLongPress);
            ribbon?.addEventListener('pointerleave', cancelLongPress);

            ribbon?.addEventListener('click', (e) => {
                if (e.target.closest('.bt-micro-btn')) return;
                switchToNode(node, true);
            });
            ribbon?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    switchToNode(node, true);
                }
            });

            slot.querySelector('[data-act="rename"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const children = getChildren(tree, node.id);
                if (children.length > 0) {
                    const proceed = await openModal({
                        title: '母线重命名提示',
                        desc: `「${node.label}」已有 ${children.length} 条子支线从它分叉。重命名仅修改树记录，不影响子存档。`,
                        confirmText: '继续重命名',
                    });
                    if (!proceed) return;
                }
                const newLabel = await openModal({
                    title: '重命名分支',
                    inputValue: node.label,
                    placeholder: '输入新的分支名称',
                    confirmText: '保存',
                });
                if (newLabel) {
                    node.label = newLabel;
                    saveSettings();
                    renderDrawerContent();
                }
            });

            slot.querySelector('[data-act="delete"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const children = getChildren(tree, node.id);
                if (children.length > 0) {
                    await openModal({
                        title: '母线防误删保护',
                        desc: `「${node.label}」仍被 ${children.length} 条子支线作为分叉母线，无法直接移除。`,
                        confirmText: '知道了',
                    });
                    return;
                }
                const ok = await openModal({
                    title: '移除末梢节点',
                    desc: `确定从分支树移除「${node.label}」吗？\n（仅移除树记录，不会删除酒馆原始存档文件）`,
                    confirmText: '确认移除',
                    danger: true,
                });
                if (ok) {
                    delete tree.nodes[nodeId];
                    saveSettings();
                    renderDrawerContent();
                    toast('已移除末梢节点', 'info');
                }
            });
        });
    }

    // ===========================
    // 7. 悬浮圆钮、管理窗与触控拖拽
    // ===========================
    function createUI() {
        if (!document.getElementById(FAB_ID)) {
            const fab = document.createElement('button');
            fab.id = FAB_ID;
            fab.type = 'button';
            fab.title = '打开剧情分支树';
            fab.setAttribute('aria-label', '打开剧情分支树');
            fab.innerHTML = `
                <svg viewBox="0 0 28 28" width="22" height="22" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M14 24V11" stroke="rgba(224, 247, 255, 0.88)" stroke-width="1.6" />
                    <path d="M14 14C10.5 11.2 6.8 11.5 4.8 14.5" stroke="rgba(148, 232, 255, 0.72)" stroke-width="1.3" />
                    <path d="M14 13C17.6 10.2 21.2 10.6 23.2 13.6" stroke="rgba(148, 232, 255, 0.72)" stroke-width="1.3" />
                    <path d="M14 10.5C11.8 7.5 9.2 6.8 7.4 7.6" stroke="rgba(210, 246, 255, 0.65)" stroke-width="1.2" />
                    <path d="M14 10.5C16.2 7.5 18.8 6.8 20.6 7.6" stroke="rgba(210, 246, 255, 0.65)" stroke-width="1.2" />
                    <circle cx="14" cy="7.2" r="2" fill="rgba(255, 198, 218, 0.92)" />
                    <circle cx="19.8" cy="14.5" r="1.3" fill="rgba(148, 232, 255, 0.9)" />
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
                        <div class="bt-drawer-title-wrap">
                            <span class="bt-title-spark"></span>
                            <span class="bt-drawer-title">剧情分支</span>
                        </div>
                        <div class="bt-drawer-header-actions">
                            <button type="button" class="bt-btn bt-btn-luminous bt-btn-sm" id="bt-btn-new-here">＋ 新建分支</button>
                            <button type="button" class="bt-close-btn" id="bt-btn-close" aria-label="关闭">×</button>
                        </div>
                    </div>
                    <div id="bt-drawer-body" class="bt-drawer-body"></div>
                    <div class="bt-drawer-footer">
                        轻触绸签切线 · 长按或悬停显示微调图标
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
                desc: `第 #${mesId} 楼是其他支线的分叉起点。\n修改或删除不会自动影响已独立保存的子存档，但会导致母线与分支树记录不一致。确定继续吗？`,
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

        const chatEl = document.getElementById('chat');
        if (chatEl && !domObserver) {
            domObserver = new MutationObserver(() => injectBranchButtons());
            domObserver.observe(chatEl, { childList: true, subtree: false });
        }

        console.log(`[${EXT_NAME}] 剧情分支树插件已加载`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 500));
    } else {
        setTimeout(init, 500);
    }
})();
