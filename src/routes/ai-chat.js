const express = require('express');
const { runStoreAssistant, compareProductsWithAI, isStoreDataUnavailable } = require('../services/store-ai');
const { createRateLimiter } = require('../middleware/rate-limit');
const queue = require('../services/job-queue');

const router = express.Router();
const MAX_SESSION_HISTORY_MESSAGES = 100;
const chatRateLimit = createRateLimiter({
    namespace: 'ai-chat-session',
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: req => req.sessionID || req.ip || req.socket?.remoteAddress || 'unknown',
    message: 'Bạn đã gửi quá nhiều câu hỏi. Vui lòng thử lại sau!'
});
const compareRateLimit = createRateLimiter({
    namespace: 'ai-compare-session',
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: req => req.sessionID || req.ip || req.socket?.remoteAddress || 'unknown',
    message: 'Bạn đã yêu cầu AI so sánh quá nhiều lần. Vui lòng thử lại sau!'
});

function sessionHistory(session) {
    if (!Array.isArray(session?.ai_chat_history)) return [];
    return session.ai_chat_history.slice(-MAX_SESSION_HISTORY_MESSAGES).flatMap(item => {
        if (!item || !['user', 'assistant'].includes(item.role) || typeof item.content !== 'string') return [];
        const content = item.content.trim().slice(0, 1000);
        if (!content) return [];
        const entry = { role: item.role, content };
        if (item.role === 'assistant' && Array.isArray(item.products)) {
            entry.products = item.products.slice(0, 6);
        }
        return [entry];
    });
}

function productsForHistory(products) {
    if (!Array.isArray(products)) return [];
    return products.slice(0, 6).map(product => ({
        id: Number(product.id),
        name: String(product.name || 'Sản phẩm').slice(0, 255),
        price: Number(product.price || 0),
        old_price: product.old_price == null ? null : Number(product.old_price),
        thumbnail: product.thumbnail || null
    }));
}

router.get('/ai/history', (req, res) => {
    res.json({ success: true, history: sessionHistory(req.session) });
});

router.get('/ai/jobs/:id', async (req, res) => {
    try {
        const job = await queue.get(req.params.id);
        if (!job || job.type !== 'ai_request' || job.owner_key !== req.sessionID) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy tác vụ AI.' });
        }
    if (job.status === 'failed') return res.status(502).json({ success: false, error: 'Trợ lý AI đang tạm gián đoạn.' });
    if (job.status !== 'completed') return res.status(202).json({ success: false, pending: true, job_id: job.id });
    return res.json({ success: true, ...job.result });
    } catch (error) {
        console.error('Get AI job error:', error.message);
        return res.status(500).json({ success: false, error: 'Không thể tải kết quả AI.' });
    }
});

router.post('/ai/compare', compareRateLimit, async (req, res) => {
    try {
        const result = await compareProductsWithAI({ productIds: req.body?.product_ids });
        return res.json({ success: true, conclusion: result.conclusion });
    } catch (error) {
        if (error.status === 400 || error.status === 404) return res.status(error.status).json({ success: false, error: error.message });
        if (error.code === 'AI_NOT_CONFIGURED') return res.status(503).json({ success: false, error: 'AI chưa được cấu hình.' });
        if (error.code === 'AI_TIMEOUT') return res.status(504).json({ success: false, error: 'AI phản hồi quá chậm.' });
        console.error('AI Compare error:', error.code || error.name, error.status || '');
        return res.status(502).json({ success: false, error: 'AI tạm thời chưa thể đưa ra kết luận.' });
    }
});

router.post('/ai', chatRateLimit, async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) return res.status(400).json({ success: false, error: 'Vui lòng nhập câu hỏi!' });
    if (message.length > 1000) {
        return res.status(400).json({ success: false, error: 'Câu hỏi không được vượt quá 1000 ký tự!' });
    }
    try {
        const history = sessionHistory(req.session);
        if (req.body?.async === true || message.length > 600) {
            req.session.ai_job_access = true;
            const jobId = await queue.enqueue('ai_request', {
                message,
                history: history.length ? history : req.body.history,
                userId: req.session?.user_id
            }, { ownerKey: req.sessionID });
            return res.status(202).json({ success: true, pending: true, job_id: jobId });
        }
        const result = await runStoreAssistant({
            message,
            history: history.length ? history : req.body.history,
            userId: req.session?.user_id
        });
        req.session.ai_chat_history = [
            ...history,
            { role: 'user', content: message },
            {
                role: 'assistant',
                content: result.reply,
                products: productsForHistory(result.products)
            }
        ].slice(-MAX_SESSION_HISTORY_MESSAGES);
        return res.json({ success: true, ...result });
    } catch (error) {
        if (error.code === 'AI_NOT_CONFIGURED') {
            return res.status(503).json({ success: false, error: 'Trợ lý AI chưa được cấu hình. Vui lòng liên hệ quản trị viên.' });
        }
        if (error.code === 'AI_TIMEOUT') {
            console.error('AI Chat error:', error.code, error.status || '');
            return res.status(504).json({ success: false, error: 'Trợ lý AI phản hồi quá chậm. Vui lòng thử lại.' });
        }
        if (isStoreDataUnavailable(error)) {
            console.error('AI Chat error: STORE_DATA_UNAVAILABLE', error.code || '');
            return res.status(503).json({ success: false, error: 'Dữ liệu cửa hàng đang tạm gián đoạn. Vui lòng thử lại sau.' });
        }
        console.error('AI Chat error:', error.code || error.name, error.status || '', error.upstreamCode || '');
        if (error.code === 'AI_UPSTREAM_ERROR') {
            if (error.status === 401 || error.status === 403) {
                return res.status(503).json({ success: false, error: 'Kết nối AI chưa được cấp quyền. Vui lòng liên hệ quản trị viên kiểm tra API key và quyền truy cập model.' });
            }
            if (error.status === 429) {
                return res.status(503).json({ success: false, error: 'Dịch vụ AI đã đạt giới hạn sử dụng. Vui lòng thử lại sau hoặc liên hệ quản trị viên kiểm tra hạn mức API.' });
            }
            if (error.status === 400 || error.status === 404) {
                return res.status(503).json({ success: false, error: 'Cấu hình model AI không tương thích. Vui lòng liên hệ quản trị viên kiểm tra model và địa chỉ API.' });
            }
        }
        return res.status(502).json({ success: false, error: 'Trợ lý AI đang tạm gián đoạn. Vui lòng thử lại sau.' });
    }
});

module.exports = router;
module.exports.sessionHistory = sessionHistory;
module.exports.productsForHistory = productsForHistory;
