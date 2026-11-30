import { baseSepolia } from "viem/chains";
import { CHAIN_ID } from "../contracts.ts";

/**
 * The chat protocol between the browser and POST /api/chat. Raise it whenever the meaning of the
 * stored history or of the request changes: a page opened before the update is then asked to refresh
 * instead of sending the model an old conversation.
 */
export const CHAT_CLIENT = 3;
export const CHAT_HEADER = "x-stackday-chat";

/** True only for exactly this version, as the header carries it. */
export const currentClient = (header: string | null | undefined) => header === String(CHAT_CLIENT);

/**
 * The chat assistant runs on the test network only (founder decision, issue #108). Read from the app's
 * one network setting, CHAIN_ID: on any other network the dock is not shown and POST /api/chat refuses.
 */
export const chatAllowed = (chainId: number = CHAIN_ID): boolean => chainId === baseSepolia.id;
export const CHAT_ON: boolean = chatAllowed();
export const CHAT_OFF = "The chat assistant is only available on the Base Sepolia test network.";
