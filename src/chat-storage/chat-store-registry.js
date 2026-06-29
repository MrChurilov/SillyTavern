/**
 * Registers chat storage provider factories by stable name.
 */
export class ChatStoreRegistry {
    /** @type {Map<string, () => import('./chat-store.js').ChatStore>} */
    #factories = new Map();

    /** @type {Map<string, import('./chat-store.js').ChatStore>} */
    #instances = new Map();

    /**
     * @param {string} name Stable provider name (e.g. `jsonl`, `postgres`, `mongo`).
     * @param {() => import('./chat-store.js').ChatStore} factory
     */
    register(name, factory) {
        if (this.#factories.has(name)) {
            throw new Error(`Chat storage provider already registered: ${name}`);
        }
        this.#factories.set(name, factory);
    }

    /**
     * @param {string} name
     * @returns {import('./chat-store.js').ChatStore}
     */
    get(name) {
        if (!this.#instances.has(name)) {
            const factory = this.#factories.get(name);
            if (!factory) {
                throw new Error(`Unknown chat storage provider: ${name}`);
            }
            this.#instances.set(name, factory());
        }
        return /** @type {import('./chat-store.js').ChatStore} */ (this.#instances.get(name));
    }

    /**
     * @param {string} name
     * @returns {boolean}
     */
    has(name) {
        return this.#factories.has(name);
    }

    /** @returns {Set<string>} */
    get knownNames() {
        return new Set(this.#factories.keys());
    }
}
