/**
 * The chat protocol between the browser and POST /api/chat. Raise it whenever the meaning of the
 * stored history or of the request changes: a page opened before the update is then asked to refresh
 * instead of sending the model an old conversation.
 */
export const CHAT_CLIENT = 2;
export const CHAT_HEADER = "x-stackday-chat";

/** True only for exactly this version, as the header carries it. */
export const currentClient = (header: string | null | undefined) => header === String(CHAT_CLIENT);
