/**
 * SillyTavern 剧情分支树扩展插件 (Branch Tree Visualizer - Wish Tree Edition)
 * 纯本地存储、零外部 API、零额外 token 消耗、保留原有 branch_tree 数据结构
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

    const DEFAULT_SETTINGS = {
        fabPos: { right: 16, bottom: 110 },
        trees: {}, // { [scopeKey]: { nodes: { [id]: BranchNode } } }
    };

    let isSwitching = false;
    let isDragging = false;
    let dragMoved = false;
    let domObserver = null;

    // ===========================
    // 1. SillyTavern 接口适配层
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

        function getDepth(node, guard = new Set()) {
            if (!node || !node.parentId || !nodeMap[node.parentId] || guard.has(node.id)) return 0;
            guard.add(node.id);
            return 1 + getDepth(nodeMap[node.parentId], guard);
        }

        function walk(node) {
            if (!node || visited.has(node.id)) return;
            visited.add(node.id);
            ordered.push({
                node,
                depth: getDepth(node),
                orderIndex: ordered.length,
            });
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
            toast(`已系上「${node.label}」`, 'success');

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
    // 4. 统一深色磨砂朱红弹窗
    // ===========================
    function openModal({ title, desc = '', inputValue = null, placeholder = '', confirmText = '确定', danger = false }) {
        return new Promise((resolve) => {
            closeModal();

            const overlay = document.createElement('div');
            overlay.id = MODAL_ID;
            overlay.innerHTML = `
                <div class="bt-modal-card" role="dialog" aria-modal="true">
                    <div class="bt-modal-accent-bar"></div>
                    <div class="bt-modal-title">${escapeHtml(title)}</div>
                    ${desc ? `<div class="bt-modal-desc">${escapeHtml(desc)}</div>` : ''}
                    ${inputValue !== null ? `
                        <div class="bt-modal-input-wrap">
                            <input id="bt-modal-input" class="bt-modal-input" type="text" value="${escapeHtml(inputValue)}" placeholder="${escapeHtml(placeholder)}" maxlength="40" autocomplete="off" />
                        </div>
                    ` : ''}
                    <div class="bt-modal-actions">
                        <button type="button" class="bt-btn bt-btn-ghost" data-act="cancel">取消</button>
                        <button type="button" class="bt-btn ${danger ? 'bt-btn-danger' : 'bt-btn-vermilion'}" data-act="ok">${escapeHtml(confirmText)}</button>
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
            title: '系上新红绳 · 新建分支',
            desc: `将在第 #${targetMesId} 楼生成独立存档，并按创建顺序挂到许愿树枝干上`,
            inputValue: '',
            placeholder: '例如：分手线 / 和好线 / 坦白局',
            confirmText: '系上签牌',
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
            toast(`已挂上签牌「${finalLabel}」`, 'success');

            const jump = await openModal({
                title: '签牌已挂妥',
                desc: `是否立即切换到新支线「${finalLabel}」？`,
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
    // 6. 纯 SVG 古树剪影 + 垂落红绳签牌渲染
    // ===========================
    function buildWishTreeSvg(count) {
        // 随签牌数量适度延展横向冠幅与高度
        const extraSpread = Math.min(90, Math.max(0, (count - 3) * 10));
        const width = 360 + extraSpread;
        const height = 228;
        const cx = Math.round(width * 0.5);

        // 锚点：按创建顺序分布在树干与左右枝干上，供红绳垂直垂落
        const anchors = [];
        const branchCount = Math.max(count, 1);

        // 左枝、中冠、右枝三组骨架锚点轮流分配，保持自然错落
        const slots = [
            { x: cx - 102 - extraSpread * 0.25, y: 108 },
            { x: cx + 104 + extraSpread * 0.25, y: 104 },
            { x: cx - 54 - extraSpread * 0.12, y: 74 },
            { x: cx + 56 + extraSpread * 0.12, y: 72 },
            { x: cx - 128 - extraSpread * 0.32, y: 130 },
            { x: cx + 128 + extraSpread * 0.32, y: 126 },
            { x: cx, y: 56 },
            { x: cx - 26, y: 94 },
            { x: cx + 28, y: 92 },
        ];

        for (let i = 0; i < branchCount; i++) {
            if (i < slots.length) {
                anchors.push(slots[i]);
            } else {
                const side = i % 2 === 0 ? -1 : 1;
                const tier = Math.floor((i - slots.length) / 2);
                anchors.push({
                    x: cx + side * (46 + ((tier * 29) % 108)),
                    y: 66 + ((tier * 17) % 68),
                });
            }
        }

        const svg = `
            <svg class="bt-wish-tree-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
                <defs>
                    <linearGradient id="btTrunkGrad" x1="0%" y1="0%" x2="0%" y2="100%">
                        <stop offset="0%" stop-color="rgba(235, 224, 214, 0.22)" />
                        <stop offset="100%" stop-color="rgba(165, 146, 134, 0.12)" />
                    </linearGradient>
                    <radialGradient id="btCanopyGlow" cx="50%" cy="42%" r="55%">
                        <stop offset="0%" stop-color="rgba(224, 82, 68, 0.14)" />
                        <stop offset="100%" stop-color="rgba(224, 82, 68, 0)" />
                    </radialGradient>
                </defs>

                <!-- 树冠微光 -->
                <ellipse cx="${cx}" cy="96" rx="${132 + extraSpread * 0.35}" ry="68" fill="url(#btCanopyGlow)" />

                <!-- 古树剪影骨架 -->
                <path d="
                    M ${cx - 26} ${height - 6}
                    Q ${cx - 14} ${height - 46}, ${cx - 10} ${height - 96}
                    Q ${cx - 12} ${height - 134}, ${cx - 4} ${height - 168}
                    L ${cx + 12} ${height - 168}
                    Q ${cx + 7} ${height - 126}, ${cx + 13} ${height - 86}
                    Q ${cx + 18} ${height - 44}, ${cx + 34} ${height - 6}
                    Z
                " fill="url(#btTrunkGrad)" />

                <!-- 主枝干 -->
                <path d="
                    M ${cx - 6} 126
                    Q ${cx - 58} 112, ${cx - 126 - extraSpread * 0.25} 126
                    M ${cx + 5} 120
                    Q ${cx + 62} 102, ${cx + 128 + extraSpread * 0.25} 120
                    M ${cx - 3} 104
                    Q ${cx - 38} 76, ${cx - 66} 72
                    M ${cx + 2} 98
                    Q ${cx + 36} 72, ${cx + 66} 70
                    M ${cx} 96
                    Q ${cx} 62, ${cx + 4} 48
                " fill="none" stroke="rgba(232, 220, 210, 0.24)" stroke-width="5.5" stroke-linecap="round" />

                <!-- 细梢点缀 -->
                <path d="
                    M ${cx - 92} 115 L ${cx - 108} 97
                    M ${cx + 94} 110 L ${cx + 112} 92
                    M ${cx - 48} 74 L ${cx - 56} 58
                    M ${cx + 48} 72 L ${cx + 58} 56
                " fill="none" stroke="rgba(232, 220, 210, 0.16)" stroke-width="2.4" stroke-linecap="round" />

                <!-- 枝头朱红许愿结 -->
                <circle cx="${cx - 108}" cy="97" r="2.6" fill="rgba(229, 83, 69, 0.65)" />
                <circle cx="${cx + 112}" cy="92" r="2.6" fill="rgba(229, 83, 69, 0.65)" />
                <circle cx="${cx + 4}" cy="48" r="3" fill="rgba(229, 83, 69, 0.72)" />
            </svg>
        `;

        return { svg, anchors, width };
    }

    function renderDrawerContent() {
        const body = document.getElementById('bt-drawer-body');
        if (!body) return;

        const state = ensureCurrentTree();
        if (!state) {
            body.innerHTML = `<div class="bt-empty">请先打开一个角色或群组聊天后再查看许愿树</div>`;
            return;
        }

        const { tree, currentNode } = state;
        const ordered = getOrderedNodesByCreation(tree);
        const { svg, anchors, width } = buildWishTreeSvg(ordered.length);

        const tagsHtml = ordered.map((item, idx) => {
            const n = item.node;
            const isCurrent = n.id === currentNode.id;
            const children = getChildren(tree, n.id);
            const isLeaf = children.length === 0;
            const anchor = anchors[idx] || { x: width * 0.5, y: 100 };
            const cordLen = 28 + (idx % 3) * 10;
            const swingDelay = ((idx * 0.45) % 2.4).toFixed(2);
            const forkText = n.forkMesId !== null && n.forkMesId !== undefined
                ? `#${n.forkMesId}楼`
                : '根线';

            return `
                <div class="bt-wish-item ${isCurrent ? 'is-current' : ''}"
                     data-id="${escapeHtml(n.id)}"
                     style="--bt-anchor-x:${anchor.x}px; --bt-anchor-y:${anchor.y}px; --bt-delay:-${swingDelay}s;">
                    <svg class="bt-cord-svg" viewBox="0 0 24 ${cordLen + 8}" width="24" height="${cordLen + 8}" aria-hidden="true">
                        <circle cx="12" cy="3" r="2.2" fill="${isCurrent ? '#ff6b5b' : 'rgba(218, 86, 72, 0.72)'}" />
                        <path d="M 12 4 Q ${idx % 2 === 0 ? 10 : 14} ${cordLen * 0.55}, 12 ${cordLen + 5}"
                              fill="none"
                              stroke="${isCurrent ? '#ff7c6e' : 'rgba(216, 84, 70, 0.75)'}"
                              stroke-width="${isCurrent ? '2' : '1.4'}" />
                    </svg>
                    <div class="bt-wish-tag" style="margin-top:${cordLen}px;">
                        <button type="button" class="bt-wish-hit" data-act="switch" title="切换到「${escapeHtml(n.label)}」">
                            <span class="bt-wish-seq">${idx + 1}</span>
                            <span class="bt-wish-label">${escapeHtml(n.label)}</span>
                            <span class="bt-wish-meta">${forkText} · ${formatTime(n.createdAt)}</span>
                        </button>
                        <div class="bt-wish-ops">
                            <button type="button" class="bt-mini-op" data-act="rename" title="重命名">改</button>
                            ${isLeaf && !isCurrent
                                ? `<button type="button" class="bt-mini-op danger" data-act="delete" title="移除末梢节点">删</button>`
                                : ''}
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        body.innerHTML = `
            <div class="bt-wish-stage">
                <div class="bt-tree-banner" style="width:${width}px;">
                    ${svg}
                </div>
                <div class="bt-wish-rack">
                    ${tagsHtml}
                </div>
            </div>
        `;

        // 绑定切线、重命名与末梢防误删
        body.querySelectorAll('.bt-wish-item').forEach(itemEl => {
            const nodeId = itemEl.dataset.id;
            const node = tree.nodes[nodeId];
            if (!node) return;

            itemEl.querySelector('[data-act="switch"]')?.addEventListener('click', () => {
                switchToNode(node, true);
            });

            itemEl.querySelector('[data-act="rename"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const children = getChildren(tree, node.id);
                const isMother = children.length > 0;
                if (isMother) {
                    const proceed = await openModal({
                        title: '母线重命名提示',
                        desc: `「${node.label}」已有 ${children.length} 条子支线从它分叉。重命名仅修改树标签，不影响子存档，确定继续吗？`,
                        confirmText: '继续重命名',
                    });
                    if (!proceed) return;
                }
                const newLabel = await openModal({
                    title: '重命名签牌',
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

            itemEl.querySelector('[data-act="delete"]')?.addEventListener('click', async (e) => {
                e.stopPropagation();
                const children = getChildren(tree, node.id);
                if (children.length > 0) {
                    await openModal({
                        title: '母线防误删保护',
                        desc: `「${node.label}」仍被 ${children.length} 条子支线作为分叉母线，请先处理子支线后再移除。`,
                        confirmText: '知道了',
                    });
                    return;
                }
                const ok = await openModal({
                    title: '摘下末梢签牌',
                    desc: `确定从许愿树移除「${node.label}」吗？\n（仅移除树记录，不会删除酒馆原始聊天存档文件，如需清理请手动删除）`,
                    confirmText: '确认移除',
                    danger: true,
                });
                if (ok) {
                    delete tree.nodes[nodeId];
                    saveSettings();
                    renderDrawerContent();
                    toast('已摘下该末梢签牌', 'info');
                }
            });
        });
    }

    // ===========================
    // 7. 悬浮许愿树圆钮、磨砂管理窗与触控拖拽
    // ===========================
    function createUI() {
        if (!document.getElementById(FAB_ID)) {
            const fab = document.createElement('button');
            fab.id = FAB_ID;
            fab.type = 'button';
            fab.title = '打开剧情许愿树';
            fab.setAttribute('aria-label', '打开剧情许愿树');
            fab.innerHTML = `
                <svg viewBox="0 0 32 32" width="24" height="24" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M16 27V13" stroke="currentColor" stroke-width="2.1" />
                    <path d="M12 27.5c2.2-1.2 5.8-1.2 8 0" stroke="currentColor" stroke-width="1.8" />
                    <path d="M16 18.5c-3.8-1.4-6.8-.5-9.5 1.8" stroke="currentColor" stroke-width="1.8" />
                    <path d="M16 17.5c3.8-1.6 6.8-.7 9.5 1.6" stroke="currentColor" stroke-width="1.8" />
                    <path d="M16 13.5c-2.5-2.6-5.2-3.4-7.8-2.4" stroke="currentColor" stroke-width="1.6" />
                    <path d="M16 13.5c2.5-2.6 5.2-3.4 7.8-2.4" stroke="currentColor" stroke-width="1.6" />
                    <path d="M10.5 19.3v4.2" stroke="#ff6b5b" stroke-width="1.4" />
                    <rect x="8.6" y="23.2" width="3.8" height="2.4" rx="0.7" fill="#e55345" />
                    <path d="M21.8 18.4v3.8" stroke="#ff6b5b" stroke-width="1.4" />
                    <rect x="19.9" y="21.9" width="3.8" height="2.4" rx="0.7" fill="#e55345" />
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
                <aside id="${DRAWER_ID}" role="dialog" aria-label="剧情许愿树">
                    <div class="bt-drawer-header">
                        <div class="bt-drawer-title-wrap">
                            <span class="bt-title-knot"></span>
                            <span class="bt-drawer-title">剧情许愿树</span>
                        </div>
                        <div class="bt-drawer-header-actions">
                            <button type="button" class="bt-btn bt-btn-vermilion bt-btn-sm" id="bt-btn-new-here">＋ 系新绳</button>
                            <button type="button" class="bt-close-btn" id="bt-btn-close" aria-label="关闭">×</button>
                        </div>
                    </div>
                    <div id="bt-drawer-body" class="bt-drawer-body"></div>
                    <div class="bt-drawer-footer">
                        轻触红绳签牌即可切档并定位分叉楼层 · 纯本地存储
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
            btn.title = '从此楼系上新剧情分支';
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

        console.log(`[${EXT_NAME}] 剧情许愿树插件已加载`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 500));
    } else {
        setTimeout(init, 500);
    }
})();
