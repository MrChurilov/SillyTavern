/**
 * Shared message field projection for chat storage backends.
 *
 * @param {object} message
 * @returns {{
 *   role: string | null,
 *   name: string | null,
 *   content: string | null,
 *   isUser: boolean | null,
 *   isSystem: boolean | null,
 *   sendDate: Date | null,
 *   idempotencyKey: string | null,
 * }}
 */
export function deriveMessageColumns(message) {
    const explicitRole = typeof message.role === 'string' ? message.role.trim() : '';
    const role = explicitRole
        ? explicitRole
        : (message.is_system === true
            ? 'system'
            : (message.is_user === true
                ? 'user'
                : (message.is_user === false ? 'assistant' : null)));
    const name = typeof message.name === 'string' ? message.name : null;
    const content = typeof message.mes === 'string' ? message.mes : null;
    const isUser = typeof message.is_user === 'boolean' ? message.is_user : null;
    const isSystem = typeof message.is_system === 'boolean' ? message.is_system : null;

    let sendDate = null;
    if (message.send_date) {
        const parsed = new Date(message.send_date);
        if (!Number.isNaN(parsed.getTime())) {
            sendDate = parsed;
        }
    }

    const idempotencyKey = typeof message.idempotency_key === 'string'
        ? message.idempotency_key
        : (typeof message.idempotencyKey === 'string' ? message.idempotencyKey : null);

    return { role, name, content, isUser, isSystem, sendDate, idempotencyKey };
}

/**
 * @param {object} message SillyTavern message object (raw JSONL payload).
 * @returns {string}
 */
export function messageTextFromPayload(message) {
    const derived = deriveMessageColumns(message);
    return derived.content ?? '';
}
