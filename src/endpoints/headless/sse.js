/**
 * @param {import('express').Response} res
 */
export function setupSseHeaders(res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
}

/**
 * @param {import('express').Response} res
 * @param {string} event
 * @param {object} data
 */
export function writeSseEvent(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    if (typeof res.flush === 'function') {
        res.flush();
    }
}
