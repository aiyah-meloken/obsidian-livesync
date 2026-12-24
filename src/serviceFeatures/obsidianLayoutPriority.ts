/** Obsidian layout admission, scheduled recovery, and ordinary start-up run in this order. */
export const OBSIDIAN_LAYOUT_PRIORITY = {
    readPairing: 0,
    admission: 1,
    scram: 5,
    pairing: 7,
    fetch: 10,
    rebuild: 20,
    openDatabase: 25,
    compatibilityReview: 30,
} as const;
