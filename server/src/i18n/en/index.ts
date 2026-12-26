import { addEnglish } from "../../../../shared/i18n.ts";
import { accountsEn } from "./accounts.ts";
import { channelsEn } from "./channels.ts";
import { computersEn } from "./computers.ts";
import { remoteAccessEn } from "./remote-access.ts";
import { userFacingEn } from "./user-facing.ts";

addEnglish({ ...accountsEn, ...userFacingEn, ...channelsEn, ...computersEn, ...remoteAccessEn });
