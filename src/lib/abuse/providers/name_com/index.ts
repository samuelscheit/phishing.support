import { cleanDnsProvider } from "../kit/cleandns_provider";
import { NAME_COM_PROVIDER } from "./definition";

export const nameCom = cleanDnsProvider(NAME_COM_PROVIDER, ["name.com"]);
