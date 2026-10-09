import { BadRequestError, ConflictError } from "http-errors-enhanced";
import { decryptConfigTransferPayload } from "./envelope";
import {
	InvalidConfigTransferEnvelopeError,
	InvalidConfigTransferError,
	UnsupportedConfigTransferEnvelopeVersionError,
	UnsupportedConfigTransferVersionError,
} from "./errors";
import { parseConfigTransferPayload } from "./payload";
import { prepareImport } from "./prepare-import";
import { assertImportAllowed, storeImport } from "./store";

const decodeEncryptedPayload = async (encryptedConfig: string, exportPassphrase: string) => {
	let decryptedPayload: string;

	try {
		decryptedPayload = await decryptConfigTransferPayload(encryptedConfig, exportPassphrase);
	} catch (error) {
		if (error instanceof UnsupportedConfigTransferEnvelopeVersionError) {
			throw new BadRequestError(error.message);
		}
		if (error instanceof InvalidConfigTransferEnvelopeError) {
			throw new InvalidConfigTransferError();
		}

		throw error;
	}

	let rawPayload: unknown;
	try {
		rawPayload = JSON.parse(decryptedPayload);
	} catch {
		throw new InvalidConfigTransferError();
	}

	try {
		return parseConfigTransferPayload(rawPayload);
	} catch (error) {
		if (error instanceof UnsupportedConfigTransferVersionError) {
			throw new BadRequestError(error.message);
		}

		throw new InvalidConfigTransferError();
	}
};

export const importConfig = async (
	organizationId: string,
	userId: string,
	encryptedConfig: string,
	exportPassphrase: string,
	replaceExisting = false,
	expectedOrganizationId?: string,
) => {
	if (replaceExisting && expectedOrganizationId !== organizationId) {
		throw new ConflictError(
			"Organization changed or was not confirmed. Reopen configuration import and confirm the target organization.",
		);
	}

	assertImportAllowed(organizationId, userId, replaceExisting);
	const payload = await decodeEncryptedPayload(encryptedConfig, exportPassphrase);
	const { prepared, warnings } = await prepareImport(payload);
	const imported = storeImport(organizationId, userId, prepared, replaceExisting);

	return { imported, warnings };
};
