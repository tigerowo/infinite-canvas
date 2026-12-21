import type { DirectAIProvider } from "@/lib/model-channel";
import { apimartDirectProtocol } from "./apimart";
import { arkDirectProtocol } from "./ark";
import { autodlDirectProtocol } from "./autodl";
import { tokenDanceDirectProtocol } from "./tokendance";
import type { DirectProtocolAdapter } from "./types";

export const directProtocolAdapters: Readonly<Record<DirectAIProvider, DirectProtocolAdapter>> = {
    apimart: apimartDirectProtocol,
    autodl: autodlDirectProtocol,
    ark: arkDirectProtocol,
    tokendance: tokenDanceDirectProtocol,
};
