const PROMPT_MODE = 'simple-headless-v1';

const DEBUG_LIMITATIONS = [
    'simple server-side prompt builder',
    'does not match full SillyTavern UI PromptManager yet',
    'world info not applied',
    'memory not applied',
    'regex/macros not applied',
];

/**
 * @param {object} metadata Chat JSONL header (line 0)
 * @param {object[]} messages Normalized chat messages
 * @returns {string}
 */
function resolvePromptUserName(metadata, messages) {
    const headerName = metadata?.user_name;
    if (typeof headerName === 'string' && headerName.length > 0 && headerName !== 'unused') {
        return headerName;
    }

    for (const msg of messages) {
        if (msg.role === 'user' && typeof msg.name === 'string' && msg.name.trim().length > 0) {
            return msg.name.trim();
        }
    }

    return 'User';
}

/**
 * @param {object} character Normalized headless character
 * @returns {string}
 */
function buildCharacterCardSystemContent(character) {
    const sections = [];
    const name = (character.name ?? '').trim();

    if (name) {
        sections.push(`Character: ${name}`);
    }

    const fields = [
        ['Description', character.description],
        ['Personality', character.personality],
        ['Scenario', character.scenario],
        ['Example dialogue', character.mes_example],
    ];

    for (const [label, value] of fields) {
        const text = (value ?? '').trim();
        if (text) {
            sections.push(`${label}:\n${text}`);
        }
    }

    return sections.join('\n\n');
}

/**
 * @param {object[]} messages Normalized chat messages
 * @returns {object[]} OpenAI-style { role, content } messages
 */
function chatMessagesToPromptMessages(messages) {
    const result = [];

    for (const msg of messages) {
        const content = (msg.content ?? '').trim();
        if (!content) {
            continue;
        }
        result.push({
            role: msg.role,
            content,
        });
    }

    return result;
}

/**
 * @param {{ character: object, chat: object, latestUserMessage?: string }} params
 * @returns {{ prompt: object, debug: object }}
 */
export function buildSimpleHeadlessPrompt({ character, chat, latestUserMessage }) {
    const charName = (character.name ?? '').trim() || 'Character';
    const userName = resolvePromptUserName(chat.metadata, chat.messages);
    const messages = [];

    messages.push({
        role: 'system',
        content: `Write ${charName}'s next reply in a fictional chat between ${charName} and ${userName}.`,
    });

    const cardContent = buildCharacterCardSystemContent(character);
    if (cardContent) {
        messages.push({
            role: 'system',
            content: cardContent,
        });
    }

    // TODO: Later add context budget / middle-out / summary trimming.
    messages.push(...chatMessagesToPromptMessages(chat.messages));

    const hasUnsaved = typeof latestUserMessage === 'string' && latestUserMessage.trim().length > 0;
    if (hasUnsaved) {
        messages.push({
            role: 'user',
            content: latestUserMessage,
        });
    }

    const historyCount = chat.messages.filter(m => (m.content ?? '').trim().length > 0).length;
    const messageCount = historyCount + (hasUnsaved ? 1 : 0);

    return {
        prompt: {
            mode: PROMPT_MODE,
            messages,
        },
        debug: {
            characterId: chat.characterId,
            chatId: chat.id,
            messageCount,
            hasUnsavedLatestMessage: hasUnsaved,
            limitations: [...DEBUG_LIMITATIONS],
        },
    };
}
