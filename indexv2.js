/**
 * SillyTavern 剧情分支树扩展插件 (st-story-tree)
 * 纯本地存储、零外部 API、零额外 token 消耗、保留原有 branch_tree 数据结构
 * 兼容：PC / Termux / Android Chrome / Android WebView APK / iPad Safari
 */
(function () {
    'use strict';

    const EXT_NAME = 'st_branch_tree';
    const REPO_DIR_NAME = 'st-story-tree';
    const BASE_ASSET_PATH = `/scripts/extensions/third-party/${REPO_DIR_NAME}/`;
    const ASSET_VERSION = '?v=1.0.1';
    const BG_IMAGE_FILE = 'mmexport1798649939592.jpg';
    const STYLE_FILE = 'stylev2.css';

    const FAB_ID = 'bt-fab-btn';
    const OVERLAY_ID = 'bt-drawer-overlay';
    const DRAWER_ID = 'bt-drawer';
    const MODAL_ID = 'bt-modal-overlay';
    const MSG_BTN_CLASS = 'bt-msg-branch-btn';
    const EXT_MENU_ITEM_ID = 'bt-extensions-menu-item';

    const DEFAULT_SETTINGS = {
        fabPos: { right: 14, bottom: 110 },
        trees: {},
    };

    let isInitialized = false;
    let isSwitching = false;
    let isDragging = false;
    let dragMoved = false;
    let domObserver = null;
    let extMenuObserver = null;
    let longPressTimer = null;
    let longPressFired = false;
    let fabEnsureTimer = null;
    let forkGuardBound = false;
    let resizeBound = false;

    // ===========================
    // 1. SillyTavern 接口适配层与静态资源路径
    // ===========================
    function getCtx() {
        try {
            if (typeof SillyTavern !== 'undefined' && SillyTavern && typeof SillyTavern.getContext === 'function') {
                return SillyTavern.getContext();
            }
            if (typeof window !== 'undefined' && window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
                return window.SillyTavern.getContext();
            }
        } catch (err) {
            console.warn(`[${EXT_NAME}] getContext 异常:`, err);
        }
        return null;
    }

    function getAssetUrl(fileName) {
        const clean = String(fileName || '').replace(/^\/+/, '');
        const hasVersion = clean.includes('?v=');
        const target = hasVersion ? clean : `${clean}${ASSET_VERSION}`;
        return `${BASE_ASSET_PATH}${target}`;
    }

    function getWillowImageUrl() {
        return getAssetUrl(BG_IMAGE_FILE);
    }

    function ensureStyleSheetLoaded() {
        try {
            const href = getAssetUrl(STYLE_FILE);
            const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
            const existing = links.find((link) => {
                const raw = link.getAttribute('href') || '';
                return raw.includes(`/${REPO_DIR_NAME}/`) && raw.includes('.css');
            });
            if (existing) {
                if ((existing.getAttribute('href') || '') !== href) {
                    existing.setAttribute('href', href);
                }
                return;
            }
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.type = 'text/css';
            link.href = href;
            (document.head || document.documentElement).appendChild(link);
        } catch (err) {
            console.warn(`[${EXT_NAME}] 加载样式表失败:`, err);
        }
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
        if (!s.fabPos) s.fabPos = { right: 14, bottom: 110 };
        return s;
    }

    function saveSettings() {
        try {
            const ctx = getCtx();
            if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
                ctx.saveSettingsDebounced();
            }
        } catch (err) {
            console.warn(`[${EXT_NAME}] saveSettingsDebounced 异常:`, err);
        }
        try {
            localStorage.setItem(EXT_NAME + '_backup', JSON.stringify(getSettings()));
        } catch (_) {
            /* ignore */
        }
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

        if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characters && ctx.characters[ctx.characterId]) {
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
        try {
            if (window.toastr && typeof window.toastr[type] === 'function') {
                window.toastr[type](msg);
                return;
            }
            let el = document.getElementById('bt-toast');
            if (!el) {
                el = document.createElement('div');
                el.id = 'bt-toast';
                (document.body || document.documentElement).appendChild(el);
            }
            el.textContent = msg;
            el.className = `bt-toast show ${type}`;
            clearTimeout(el._t);
            el._t = setTimeout(() => el.classList.remove('show'), 2600);
        } catch (_) {
            /* ignore */
        }
    }

    // ===========================
    // 2. 分支树数据结构管理 (branch_tree)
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

        let currentNode = Object.values(tree.nodes).find((n) => n.chatFile === scope.chatFile);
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
            .filter((n) => n.parentId === parentId)
            .sort((a, b) => a.createdAt - b.createdAt);
    }

    function getProtectedForkFloors(tree, nodeId) {
        const children = getChildren(tree, nodeId);
        return children
            .map((c) => Number(c.forkMesId))
            .filter((v) => Number.isFinite(v) && v >= 0);
    }

    function getOrderedNodesByCreation(tree) {
        const nodes = Object.values(tree.nodes || {});
        const nodeMap = tree.nodes || {};
        const roots = nodes
            .filter((n) => !n.parentId || !nodeMap[n.parentId])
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

        roots.forEach((r) => walk(r));
        nodes
            .filter((n) => !visited.has(n.id))
            .sort((a, b) => a.createdAt - b.createdAt)
            .forEach((n) => walk(n));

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
        try {
            const el = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
            if (!el) return;
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('bt-floor-highlight');
            setTimeout(() => el.classList.remove('bt-floor-highlight'), 2200);
        } catch (_) {
            /* ignore */
        }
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
            (document.body || document.documentElement).appendChild(overlay);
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
            title: '新增分支',
            desc: `第 #${targetMesId} 楼 · 生成独立存档并垂挂于树梢`,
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
    // 6. 本地发光树底图 + 竖排细长吊牌渲染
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

        const lineLengths = [26, 54, 34, 62, 22, 48, 38, 58];

        const tagsHtml = ordered.map((node, idx) => {
            const isCurrent = node.id === currentNode.id;
            const children = getChildren(tree, node.id);
            const isLeaf = children.length === 0;
            const lineH = lineLengths[idx % lineLengths.length];
            const swayDelay = ((idx * 0.65) % 3.6).toFixed(2);
            const swayDir = idx % 2 === 0 ? 1 : -1;

            const butterflyBadge = isCurrent ? `
                <span class="bt-tag-butterfly" aria-hidden="true">
                    <svg viewBox="0 0 20 16" width="14" height="11" fill="none">
                        <path d="M10 8C7.8 3.2 2.4 2.8 2 6.8C1.7 9.6 5.2 10.6 10 9Z" fill="rgba(255,255,255,0.9)" />
                        <path d="M10 8C12.2 3.2 17.6 2.8 18 6.8C18.3 9.6 14.8 10.6 10 9Z" fill="rgba(255,255,255,0.9)" />
                        <path d="M10 9C7.6 10.4 5.6 13.6 7.5 14.7C8.9 15.5 9.7 12.8 10 9.9Z" fill="rgba(205,244,255,0.82)" />
                        <path d="M10 9C12.4 10.4 14.4 13.6 12.5 14.7C11.1 15.5 10.3 12.8 10 9.9Z" fill="rgba(205,244,255,0.82)" />
                    </svg>
                </span>
            ` : '';

            return `
                <div class="bt-hang-item ${isCurrent ? 'is-current' : ''}"
                     data-id="${escapeHtml(node.id)}"
                     style="--bt-line-h:${lineH}px; --bt-delay:-${swayDelay}s; --bt-sway-dir:${swayDir};">
                    <div class="bt-hang-line" aria-hidden="true"></div>
                    <div class="bt-tag-shell" role="button" tabindex="0" aria-label="切换到分支 ${escapeHtml(node.label)}">
                        <div class="bt-tag-hole" aria-hidden="true"></div>
                        ${butterflyBadge}
                        <span class="bt-tag-title">${escapeHtml(node.label)}</span>
                        <div class="bt-tag-drawer" aria-hidden="false">
                            <button type="button" class="bt-tag-act" data-act="rename" title="重命名">改名</button>
                            ${isLeaf && !isCurrent
                                ? `<button type="button" class="bt-tag-act danger" data-act="delete" title="移除末梢">移除</button>`
                                : ''}
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        body.innerHTML = `
            <div class="bt-willow-stage">
                <div class="bt-willow-bg" style="--bt-willow-img:url('${imgUrl}'); background-image:var(--bt-willow-img);"></div>
                <div class="bt-willow-vignette"></div>
                <div class="bt-hang-rack">
                    ${tagsHtml}
                </div>
            </div>
        `;

        body.querySelectorAll('.bt-hang-item').forEach((item) => {
            const nodeId = item.dataset.id;
            const node = tree.nodes[nodeId];
            if (!node) return;
            const shell = item.querySelector('.bt-tag-shell');

            const clearAllRevealed = (except) => {
                body.querySelectorAll('.bt-hang-item.is-actions-open').forEach((el) => {
                    if (el !== except) el.classList.remove('is-actions-open');
                });
            };

            const startPress = () => {
                longPressFired = false;
                clearTimeout(longPressTimer);
                longPressTimer = setTimeout(() => {
                    longPressFired = true;
                    clearAllRevealed(item);
                    item.classList.toggle('is-actions-open');
                }, 440);
            };
            const cancelPress = () => clearTimeout(longPressTimer);

            if (shell) {
                shell.addEventListener('pointerdown', startPress);
                shell.addEventListener('pointerup', cancelPress);
                shell.addEventListener('pointercancel', cancelPress);
                shell.addEventListener('pointerleave', cancelPress);

                shell.addEventListener('click', (e) => {
                    if (e.target.closest('.bt-tag-act')) return;
                    if (longPressFired) {
                        longPressFired = false;
                        return;
                    }
                    if (item.classList.contains('is-actions-open')) {
                        item.classList.remove('is-actions-open');
                        return;
                    }
                    switchToNode(node, true);
                });

                shell.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        switchToNode(node, true);
                    }
                });
            }

            const renameBtn = item.querySelector('[data-act="rename"]');
            if (renameBtn) {
                renameBtn.addEventListener('click', async (e) => {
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
            }

            const deleteBtn = item.querySelector('[data-act="delete"]');
            if (deleteBtn) {
                deleteBtn.addEventListener('click', async (e) => {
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
            }
        });
    }

    // ===========================
    // 7. 强制挂载悬浮入口、防出界拖动与 #extensionsMenu 备用入口
    // ===========================
    function clampFabPosition(right, bottom) {
        const size = 48;
        const margin = 8;
        const maxRight = Math.max(margin, (window.innerWidth || 360) - size - margin);
        const maxBottom = Math.max(margin, (window.innerHeight || 640) - size - margin);
        return {
            right: Math.min(maxRight, Math.max(margin, Number.isFinite(right) ? right : 14)),
            bottom: Math.min(maxBottom, Math.max(margin, Number.isFinite(bottom) ? bottom : 110)),
        };
    }

    function applyFabPosition(fab, pos) {
        const safe = clampFabPosition(pos.right, pos.bottom);
        fab.style.setProperty('position', 'fixed', 'important');
        fab.style.setProperty('left', 'auto', 'important');
        fab.style.setProperty('top', 'auto', 'important');
        fab.style.setProperty('right', `${safe.right}px`, 'important');
        fab.style.setProperty('bottom', `${safe.bottom}px`, 'important');
        fab.style.setProperty('z-index', '2147483647', 'important');
        fab.style.setProperty('display', 'flex', 'important');
        fab.style.setProperty('visibility', 'visible', 'important');
        fab.style.setProperty('opacity', '1', 'important');
    }

    function forceMountFabToBody() {
        try {
            const body = document.body || document.documentElement;
            if (!body) return null;

            let fab = document.getElementById(FAB_ID);
            if (!fab) {
                fab = document.createElement('button');
                fab.id = FAB_ID;
                fab.type = 'button';
                fab.title = '打开剧情分支树';
                fab.setAttribute('aria-label', '打开剧情分支树');
                fab.innerHTML = `
                    <svg viewBox="0 0 28 28" width="22" height="22" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M14 24V11" stroke="rgba(235, 248, 255, 0.9)" stroke-width="1.5" />
                        <path d="M14 14C10.5 11.2 6.8 11.5 4.8 14.5" stroke="rgba(165, 232, 255, 0.72)" stroke-width="1.25" />
                        <path d="M14 13C17.6 10.2 21.2 10.6 23.2 13.6" stroke="rgba(165, 232, 255, 0.72)" stroke-width="1.25" />
                        <path d="M14 10.5C11.8 7.5 9.2 6.8 7.4 7.6" stroke="rgba(225, 246, 255, 0.65)" stroke-width="1.15" />
                        <path d="M14 10.5C16.2 7.5 18.8 6.8 20.6 7.6" stroke="rgba(225, 246, 255, 0.65)" stroke-width="1.15" />
                        <circle cx="14" cy="7.2" r="1.9" fill="rgba(255, 255, 255, 0.92)" />
                    </svg>
                `;
                bindFabDrag(fab);
            }

            if (fab.parentElement !== body) {
                body.appendChild(fab);
            }

            const settings = getSettings();
            if (!isDragging) {
                applyFabPosition(fab, settings.fabPos);
            }
            return fab;
        } catch (err) {
            console.warn(`[${EXT_NAME}] 挂载悬浮按钮异常:`, err);
            return null;
        }
    }

    function injectExtensionsMenuItem() {
        try {
            const menu = document.getElementById('extensionsMenu');
            if (!menu || document.getElementById(EXT_MENU_ITEM_ID)) return;

            const item = document.createElement('div');
            item.id = EXT_MENU_ITEM_ID;
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.setAttribute('tabindex', '0');
            item.setAttribute('role', 'button');
            item.innerHTML = `
                <i class="fa-solid fa-code-branch extensionsMenuExtensionIcon"></i>
                <span>剧情分支树</span>
            `;
            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openDrawer();
            });
            menu.appendChild(item);
        } catch (err) {
            console.warn(`[${EXT_NAME}] 注入扩展菜单异常:`, err);
        }
    }

    function createUI() {
        try {
            ensureStyleSheetLoaded();
            forceMountFabToBody();

            const body = document.body || document.documentElement;
            if (body && !document.getElementById(OVERLAY_ID)) {
                const overlay = document.createElement('div');
                overlay.id = OVERLAY_ID;
                overlay.innerHTML = `
                    <aside id="${DRAWER_ID}" role="dialog" aria-label="剧情分支树">
                        <div class="bt-drawer-header">
                            <span class="bt-drawer-title">剧情分支</span>
                            <div class="bt-drawer-header-actions">
                                <button type="button" class="bt-ghost-btn" id="bt-btn-new-here">+ 新增分支</button>
                                <button type="button" class="bt-close-btn" id="bt-btn-close" aria-label="关闭">×</button>
                            </div>
                        </div>
                        <div id="bt-drawer-body" class="bt-drawer-body"></div>
                        <div class="bt-drawer-footer">
                            轻触吊牌切线 · 长按或悬停展开改名/移除
                        </div>
                    </aside>
                `;
                body.appendChild(overlay);

                overlay.addEventListener('click', (e) => {
                    if (e.target === overlay) closeDrawer();
                });
                const closeBtn = overlay.querySelector('#bt-btn-close');
                if (closeBtn) closeBtn.addEventListener('click', closeDrawer);
                const newBtn = overlay.querySelector('#bt-btn-new-here');
                if (newBtn) newBtn.addEventListener('click', () => triggerCreateBranch(null));
            }

            injectExtensionsMenuItem();
        } catch (err) {
            console.warn(`[${EXT_NAME}] createUI 异常:`, err);
        }
    }

    function bindFabDrag(fab) {
        let startX = 0;
        let startY = 0;
        let startRight = 14;
        let startBottom = 110;

        const onStart = (clientX, clientY) => {
            const s = getSettings();
            const safe = clampFabPosition(s.fabPos.right, s.fabPos.bottom);
            isDragging = true;
            dragMoved = false;
            startX = clientX;
            startY = clientY;
            startRight = safe.right;
            startBottom = safe.bottom;
            fab.classList.add('is-dragging');
        };

        const onMove = (clientX, clientY) => {
            if (!isDragging) return;
            const dx = startX - clientX;
            const dy = startY - clientY;
            if (Math.abs(dx) > 5 || Math.abs(dy) > 5) dragMoved = true;
            applyFabPosition(fab, {
                right: startRight + dx,
                bottom: startBottom + dy,
            });
        };

        const onEnd = () => {
            if (!isDragging) return;
            isDragging = false;
            fab.classList.remove('is-dragging');
            if (dragMoved) {
                const safe = clampFabPosition(
                    parseFloat(fab.style.right),
                    parseFloat(fab.style.bottom)
                );
                const s = getSettings();
                s.fabPos = {
                    right: Math.round(safe.right),
                    bottom: Math.round(safe.bottom),
                };
                saveSettings();
                applyFabPosition(fab, s.fabPos);
            } else {
                openDrawer();
            }
        };

        fab.addEventListener('pointerdown', (e) => {
            if (typeof fab.setPointerCapture === 'function') {
                try {
                    fab.setPointerCapture(e.pointerId);
                } catch (_) {
                    /* ignore */
                }
            }
            onStart(e.clientX, e.clientY);
        });
        fab.addEventListener('pointermove', (e) => onMove(e.clientX, e.clientY));
        fab.addEventListener('pointerup', onEnd);
        fab.addEventListener('pointercancel', onEnd);
    }

    function openDrawer() {
        createUI();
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
        try {
            const mesList = document.querySelectorAll('#chat .mes');
            mesList.forEach((mes) => {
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
        } catch (err) {
            console.warn(`[${EXT_NAME}] injectBranchButtons 异常:`, err);
        }
    }

    function setupForkFloorGuard() {
        if (forkGuardBound) return;
        forkGuardBound = true;

        document.addEventListener('click', async (e) => {
            try {
                const target = e.target && e.target.closest ? e.target.closest('.mes_edit, .mes_delete, .edit_delete') : null;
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
            } catch (err) {
                console.warn(`[${EXT_NAME}] 分叉保护拦截异常:`, err);
            }
        }, true);
    }

    // ===========================
    // 9. 安全延迟初始化与轮询启动（确保 import 阶段绝不抛错）
    // ===========================
    function startFabKeepAlive() {
        if (!fabEnsureTimer) {
            fabEnsureTimer = setInterval(() => {
                forceMountFabToBody();
                injectExtensionsMenuItem();
            }, 1800);
        }

        if (!resizeBound) {
            resizeBound = true;
            window.addEventListener('resize', () => {
                const fab = document.getElementById(FAB_ID);
                if (fab && !isDragging) {
                    applyFabPosition(fab, getSettings().fabPos);
                }
            });
        }
    }

    function init() {
        if (isInitialized) return;
        isInitialized = true;

        try {
            createUI();
            injectBranchButtons();
            setupForkFloorGuard();
            startFabKeepAlive();

            const ctx = getCtx();
            if (ctx && ctx.eventSource && ctx.event_types) {
                const { eventSource, event_types } = ctx;
                const refresh = () => {
                    setTimeout(() => {
                        forceMountFabToBody();
                        injectExtensionsMenuItem();
                        injectBranchButtons();
                        const overlay = document.getElementById(OVERLAY_ID);
                        if (overlay && overlay.classList.contains('is-open')) {
                            renderDrawerContent();
                        }
                    }, 150);
                };

                if (event_types.CHAT_CHANGED) eventSource.on(event_types.CHAT_CHANGED, refresh);
                if (event_types.CHARACTER_MESSAGE_RENDERED) eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, refresh);
                if (event_types.USER_MESSAGE_RENDERED) eventSource.on(event_types.USER_MESSAGE_RENDERED, refresh);
            }

            const chatEl = document.getElementById('chat');
            if (chatEl && !domObserver && typeof MutationObserver !== 'undefined') {
                domObserver = new MutationObserver(() => injectBranchButtons());
                domObserver.observe(chatEl, { childList: true, subtree: false });
            }

            const extMenu = document.getElementById('extensionsMenu');
            if (extMenu && !extMenuObserver && typeof MutationObserver !== 'undefined') {
                extMenuObserver = new MutationObserver(() => injectExtensionsMenuItem());
                extMenuObserver.observe(extMenu, { childList: true, subtree: false });
            }

            console.log(`[${EXT_NAME}] 剧情分支树插件已加载`);
        } catch (err) {
            console.error(`[${EXT_NAME}] init 异常:`, err);
        }
    }

    function waitForReadyAndBoot(attempts = 0) {
        try {
            const hasBody = Boolean(document && (document.body || document.documentElement));
            const ctx = getCtx();
            if (hasBody && ctx) {
                init();
                return;
            }
            if (attempts < 40) {
                setTimeout(() => waitForReadyAndBoot(attempts + 1), 400);
            } else if (hasBody) {
                // 超时后依然挂载 UI，避免上下文延迟导致入口彻底消失
                init();
            }
        } catch (err) {
            console.error(`[${EXT_NAME}] 启动轮询异常:`, err);
        }
    }

    // 异步延后启动，保证模块 import 阶段 100% 同步无异常完成
    try {
        setTimeout(() => {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', () => waitForReadyAndBoot(0), { once: true });
            } else {
                waitForReadyAndBoot(0);
            }
        }, 0);
    } catch (err) {
        console.error(`[${EXT_NAME}] 调度启动失败:`, err);
    }
})();
