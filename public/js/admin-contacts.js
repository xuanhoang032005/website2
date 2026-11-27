(function () {
    'use strict';

    let currentConversationId = null;
    let currentConversationStatus = 'loading';
    let conversations = [];
    let currentFilter = 'all';
    let socket = null;
    let typingTimeout;
    let openVersion = 0;
    let listVersion = 0;
    let sending = false;
    let loadingMessages = false;
    let bufferedMessages = [];
    const messageIds = new Set();
    const drafts = new Map();
    const el = id => document.getElementById(id);

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
    }

    function normalizeSearch(value) {
        return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase();
    }

    async function request(url, options = {}) {
        const response = await fetch(url, { credentials: 'include', ...options });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Không thể kết nối tới hộp thư. Vui lòng thử lại.');
        return data;
    }

    function notice(message = '') {
        el('inboxNoticeText').textContent = message;
        el('inboxNotice').hidden = !message;
    }

    function showToast(message, type = 'info') {
        document.querySelector('.custom-toast')?.remove();
        const toast = document.createElement('div');
        toast.className = `custom-toast ${type}`;
        toast.setAttribute('role', 'status');
        toast.textContent = message;
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 3500);
    }

    function listState(message, icon = 'fa-inbox') {
        return `<div class="inbox-list-state"><i class="fas ${icon}" aria-hidden="true"></i><p>${escapeHtml(message)}</p></div>`;
    }

    function formatRelativeTime(value) {
        const date = new Date(value);
        if (!value || Number.isNaN(date.getTime())) return '';
        const seconds = Math.max(0, (Date.now() - date.getTime()) / 1000);
        if (seconds < 60) return 'Vừa xong';
        if (seconds < 3600) return Math.floor(seconds / 60) + ' phút';
        if (seconds < 86400) return Math.floor(seconds / 3600) + ' giờ';
        if (seconds < 604800) return Math.floor(seconds / 86400) + ' ngày';
        return date.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
    }

    function renderConversationList() {
        const search = normalizeSearch(el('searchInput').value.trim());
        const filtered = conversations.filter(item => {
            const matchesFilter = currentFilter === 'all' || (currentFilter === 'unread' ? Number(item.unread_count) > 0 : item.status === currentFilter);
            return matchesFilter && normalizeSearch([item.user_name, item.full_name, item.user_email, item.email].filter(Boolean).join(' ')).includes(search);
        });
        el('inboxTotal').textContent = conversations.length;
        el('inboxUnread').textContent = conversations.reduce((sum, item) => sum + Number(item.unread_count || 0), 0);
        el('inboxOpen').textContent = conversations.filter(item => item.status === 'open').length;
        el('totalCount').textContent = search || currentFilter !== 'all' ? `${filtered.length}/${conversations.length}` : conversations.length;
        el('chatList').innerHTML = filtered.length ? filtered.map(item => {
            const id = Number(item.id);
            const name = item.user_name || item.full_name || 'Khách hàng';
            const email = item.user_email || item.email || '';
            const unread = Number(item.unread_count || 0);
            const active = currentConversationId === id;
            const status = item.status === 'open' ? 'open' : 'closed';
            const preview = item.last_message || item.first_message || 'Chưa có tin nhắn';
            return `<button type="button" class="chat-item${active ? ' active' : ''}${unread > 0 ? ' unread' : ''}" data-conversation-id="${id}" aria-pressed="${active}">
                <span class="chat-avatar">${escapeHtml(name.charAt(0).toUpperCase())}<span class="status-dot ${status}" title="${status === 'open' ? 'Đang mở' : 'Đã đóng'}"></span></span>
                <span class="chat-item-info"><span class="chat-item-name"><span>${escapeHtml(name)}</span><span class="chat-item-time">${escapeHtml(formatRelativeTime(item.last_message_at || item.created_at))}</span></span>
                <span class="chat-item-email">${escapeHtml(email)}</span><span class="chat-item-bottom"><span class="chat-item-preview">${item.last_sender === 'admin' ? 'Bạn: ' : ''}${escapeHtml(preview)}</span>${unread > 0 ? `<span class="chat-item-badge" aria-label="${unread} tin chưa đọc">${unread}</span>` : ''}</span></span></button>`;
        }).join('') : listState(conversations.length ? 'Không có hội thoại phù hợp.' : 'Chưa có liên hệ nào. Tin nhắn mới sẽ xuất hiện tại đây.');
    }

    async function loadConversations() {
        const version = ++listVersion;
        try {
            const data = await request('/api/messages/admin/conversations');
            if (version !== listVersion) return;
            conversations = Array.isArray(data.conversations) ? data.conversations : [];
            renderConversationList();
            notice();
        } catch (error) {
            if (version !== listVersion) return;
            notice(error.message);
            if (!conversations.length) el('chatList').innerHTML = listState('Chưa tải được hộp thư. Nhấn “Thử lại” để kết nối lại.', 'fa-circle-exclamation');
        }
    }

    function updateComposer() {
        const input = el('messageInput');
        const closed = currentConversationStatus !== 'open';
        input.disabled = closed;
        input.placeholder = closed ? 'Mở lại hội thoại để tiếp tục trả lời khách hàng.' : 'Viết lời giải đáp cho khách hàng...';
        el('sendBtn').disabled = closed || sending || !input.value.trim();
        el('messageLength').textContent = `${input.value.length} / 5000`;
        input.style.height = 'auto';
        input.style.height = Math.min(Math.max(input.scrollHeight, 48), 140) + 'px';
    }

    function appendMessage(message) {
        if (message.id != null && messageIds.has(String(message.id))) return;
        if (message.id != null) messageIds.add(String(message.id));
        el('chatMessages').querySelector('.inbox-list-state')?.remove();
        const node = document.createElement('div');
        node.className = `msg msg-${message.sender_type === 'admin' ? 'admin' : 'user'}`;
        const date = new Date(message.created_at);
        const time = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
        node.innerHTML = `${escapeHtml(message.content)}<span class="msg-time">${escapeHtml(time)}</span>`;
        el('chatMessages').appendChild(node);
    }

    function scrollToBottom() {
        el('chatMessages').scrollTop = el('chatMessages').scrollHeight;
    }

    async function openConversation(value) {
        const id = Number(value);
        if (!Number.isSafeInteger(id) || id < 1) return;
        if (currentConversationId && currentConversationId !== id) {
            drafts.set(currentConversationId, el('messageInput').value);
            socket?.emit('leave_conversation', currentConversationId);
        }
        const version = ++openVersion;
        currentConversationId = id;
        currentConversationStatus = 'loading';
        loadingMessages = true;
        bufferedMessages = [];
        messageIds.clear();
        el('chatEmpty').hidden = true;
        el('chatActive').hidden = false;
        el('chatHeaderName').textContent = 'Đang tải hội thoại...';
        el('chatHeaderEmail').textContent = '';
        el('chatStatusBadge').textContent = 'Đang tải';
        el('chatStatusBadge').className = 'badge-pill';
        el('chatContext').textContent = '';
        el('typingIndicator').textContent = '';
        el('messageInput').value = drafts.get(id) || '';
        el('chatMessages').innerHTML = listState('Đang tải tin nhắn...', 'fa-spinner fa-spin');
        el('toggleStatusBtn').disabled = true;
        document.querySelector('.chat-layout').classList.add('chat-open');
        renderConversationList();
        updateComposer();
        socket?.emit('join_conversation', id);
        try {
            const data = await request(`/api/messages/admin/${id}`);
            if (version !== openVersion) return;
            if (!data.conversation) throw new Error('Không tìm thấy hội thoại này.');
            const item = data.conversation;
            const name = item.user_name || item.full_name || 'Khách hàng';
            el('chatHeaderAvatar').textContent = name.charAt(0).toUpperCase();
            el('chatHeaderName').textContent = name;
            el('chatHeaderEmail').textContent = item.user_email || item.email || '';
            el('chatContext').innerHTML = '<i class="fas fa-envelope" aria-hidden="true"></i>' + escapeHtml(item.subject || 'Liên hệ từ website') + (item.phone ? ' · ' + escapeHtml(item.phone) : '');
            currentConversationStatus = item.status;
            el('chatStatusBadge').textContent = item.status === 'open' ? 'Đang mở' : 'Đã đóng';
            el('chatStatusBadge').className = `badge-pill ${item.status === 'open' ? 'open' : 'closed'}`;
            el('toggleStatusBtn').innerHTML = item.status === 'open' ? '<i class="fas fa-lock" aria-hidden="true"></i> Đóng' : '<i class="fas fa-unlock" aria-hidden="true"></i> Mở lại';
            el('toggleStatusBtn').disabled = false;
            el('chatMessages').innerHTML = '';
            (data.messages || []).forEach(appendMessage);
            bufferedMessages.forEach(appendMessage);
            bufferedMessages = [];
            if (!messageIds.size && !el('chatMessages').children.length) el('chatMessages').innerHTML = listState('Chưa có tin nhắn. Hãy bắt đầu bằng một lời chào.', 'fa-comment-dots');
            const summary = conversations.find(conversation => Number(conversation.id) === id);
            if (summary) summary.unread_count = 0;
            renderConversationList();
            updateComposer();
            scrollToBottom();
            notice();
        } catch (error) {
            if (version !== openVersion) return;
            el('chatMessages').innerHTML = listState(error.message, 'fa-circle-exclamation');
            notice(error.message);
        } finally {
            if (version === openVersion) loadingMessages = false;
        }
    }

    async function sendMessage() {
        const input = el('messageInput');
        const content = input.value.trim();
        const id = currentConversationId;
        if (sending || !id || currentConversationStatus !== 'open' || !content) return;
        if (content.length > 5000) return showToast('Tin nhắn không được vượt quá 5000 ký tự.', 'error');
        sending = true;
        updateComposer();
        try {
            const data = await request(`/api/messages/admin/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
            if (!data.success || !data.message) throw new Error('Không thể gửi tin nhắn. Vui lòng thử lại.');
            if (currentConversationId === id) {
                appendMessage(data.message);
                scrollToBottom();
                if (input.value.trim() === content) input.value = '';
                drafts.set(id, input.value);
            } else if ((drafts.get(id) || '').trim() === content) drafts.delete(id);
            await loadConversations();
        } catch (error) {
            showToast(error.message, 'error');
        } finally {
            sending = false;
            updateComposer();
        }
    }

    async function toggleConversationStatus() {
        const id = currentConversationId;
        if (!id || currentConversationStatus === 'loading') return;
        const closing = currentConversationStatus === 'open';
        if (closing && !await window.adminConfirm({ title: 'Đóng hội thoại?', message: 'Bạn có thể mở lại bất cứ lúc nào để tiếp tục hỗ trợ khách hàng.', confirmText: 'Đóng hội thoại', icon: 'fa-comment-slash', tone: 'warning' })) return;
        el('toggleStatusBtn').disabled = true;
        try {
            await request(`/api/messages/admin/${id}/${closing ? 'close' : 'reopen'}`, { method: 'PUT' });
            await loadConversations();
            if (currentConversationId === id) await openConversation(id);
        } catch (error) {
            showToast(error.message, 'error');
        } finally {
            el('toggleStatusBtn').disabled = currentConversationStatus === 'loading';
        }
    }

    function setConnection(connected) {
        const badge = el('inboxConnection');
        badge.classList.toggle('connected', connected);
        badge.innerHTML = `<span></span>${connected ? 'Đang trực tuyến' : 'Đang kết nối lại'}`;
    }

    function initSocket() {
        if (typeof io !== 'function') { setConnection(false); return; }
        socket = io({ withCredentials: true, closeOnBeforeunload: true });
        socket.on('connect', () => {
            setConnection(true);
            if (currentConversationId) socket.emit('join_conversation', currentConversationId);
            loadConversations();
        });
        socket.on('disconnect', () => setConnection(false));
        socket.on('connect_error', () => setConnection(false));
        socket.on('new_message', data => {
            if (!data.message) return;
            if (Number(data.conversation_id) === currentConversationId) {
                if (loadingMessages) bufferedMessages.push(data.message);
                else { appendMessage(data.message); scrollToBottom(); }
                if (data.message.sender_type === 'user') request(`/api/messages/admin/${currentConversationId}`).then(loadConversations).catch(() => {});
            } else if (data.message.sender_type === 'user') showToast('Bạn có tin nhắn mới từ khách hàng.');
            loadConversations();
        });
        socket.on('typing', data => {
            if (Number(data.conversation_id) !== currentConversationId || (data.sender || data.user) !== 'user') return;
            el('typingIndicator').textContent = 'Khách hàng đang nhập tin nhắn...';
            clearTimeout(typingTimeout);
            typingTimeout = setTimeout(() => { el('typingIndicator').textContent = ''; }, 2000);
        });
    }

    async function refreshInbox() {
        await loadConversations();
        if (currentConversationId) await openConversation(currentConversationId);
    }

    window.adminLogout = async function () {
        if (!await window.adminConfirm({ title: 'Đăng xuất?', message: 'Bạn có chắc muốn đăng xuất?', confirmText: 'Đăng xuất', icon: 'fa-sign-out-alt', tone: 'primary' })) return;
        try { await request('/api/auth/logout', { method: 'POST' }); window.location.href = '/login'; }
        catch (error) { showToast(error.message, 'error'); }
    };

    document.addEventListener('DOMContentLoaded', async () => {
        el('currentDate').textContent = new Date().toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: 'long' });
        el('searchInput').addEventListener('input', renderConversationList);
        el('chatList').addEventListener('click', event => {
            const button = event.target.closest('[data-conversation-id]');
            if (button) openConversation(button.dataset.conversationId);
        });
        document.querySelector('.chat-filters').addEventListener('click', event => {
            const button = event.target.closest('[data-filter]');
            if (!button) return;
            currentFilter = button.dataset.filter;
            document.querySelectorAll('.chat-filter').forEach(item => {
                item.classList.toggle('active', item === button);
                item.setAttribute('aria-pressed', String(item === button));
            });
            renderConversationList();
        });
        el('messageForm').addEventListener('submit', event => { event.preventDefault(); sendMessage(); });
        el('messageInput').addEventListener('keydown', event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendMessage(); }
        });
        el('messageInput').addEventListener('input', () => {
            updateComposer();
            if (currentConversationId) drafts.set(currentConversationId, el('messageInput').value);
            if (currentConversationStatus === 'open') socket?.emit('typing', { conversation_id: currentConversationId });
        });
        el('toggleStatusBtn').addEventListener('click', toggleConversationStatus);
        el('backToConversations').addEventListener('click', () => document.querySelector('.chat-layout').classList.remove('chat-open'));
        el('refreshInbox').addEventListener('click', refreshInbox);
        el('retryInbox').addEventListener('click', refreshInbox);
        try {
            const data = await request('/api/auth/me');
            if (!data.user || data.user.role !== 'admin') { window.location.href = '/login'; return; }
            el('adminUser').querySelector('.sidebar-user-name').textContent = data.user.full_name || 'Admin';
            el('adminUser').querySelector('.sidebar-avatar').textContent = (data.user.full_name || 'A').charAt(0).toUpperCase();
            initSocket();
            await loadConversations();
        } catch (error) { notice(error.message); }
    });

    window.addEventListener('pagehide', () => { if (socket) socket.disconnect(); });
    window.addEventListener('pageshow', event => { if (event.persisted && socket && !socket.connected) socket.connect(); });
    setInterval(() => { if (!document.hidden) loadConversations(); }, 30000);
})();
