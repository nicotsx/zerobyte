import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { importConfigMutation } from "~/client/api-client/@tanstack/react-query.gen";
import { Alert, AlertDescription, AlertTitle } from "~/client/components/ui/alert";
import { Button } from "~/client/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/client/components/ui/dialog";
import { Input } from "~/client/components/ui/input";
import { Label } from "~/client/components/ui/label";
import { SecretInput } from "~/client/components/ui/secret-input";
import { useOrganizationContext } from "~/client/hooks/use-org-context";
import { usePermissions } from "~/client/hooks/use-permissions";
import { parseError } from "~/client/lib/errors";
import {
	CONFIG_TRANSFER_MAX_FILE_BYTES,
	CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH,
	CONFIG_TRANSFER_PASSPHRASE_MIN_LENGTH,
} from "~/lib/config-transfer";

const CONFIRMATION = "ERASE AND IMPORT";

type ImportTarget = { id: string; name: string };

export function ConfigImportDialog() {
	const permissions = usePermissions();
	const { activeOrganization } = useOrganizationContext();

	const canImport = permissions.can("recoveryKey.download");

	if (!canImport || permissions.activeOrganizationId !== activeOrganization.id) return null;

	return <OrganizationConfigImportDialog key={activeOrganization.id} organization={activeOrganization} />;
}

function OrganizationConfigImportDialog({ organization }: { organization: ImportTarget }) {
	const permissions = usePermissions();

	const [open, setOpen] = useState(false);
	const [target, setTarget] = useState<ImportTarget | null>(null);
	const [importFile, setImportFile] = useState<File | null>(null);
	const [exportPassphrase, setExportPassphrase] = useState("");
	const [confirmation, setConfirmation] = useState("");

	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [importResult, setImportResult] = useState<{ target: ImportTarget; warnings: string[] } | null>(null);

	const busy = useRef(false);
	const canImport = permissions.can("recoveryKey.download");

	const importConfig = useMutation(importConfigMutation());

	const clearInputs = () => {
		setImportFile(null);
		setExportPassphrase("");
		setConfirmation("");
		setError(null);
	};

	const handleOpenChange = (nextOpen: boolean) => {
		if (busy.current) return;

		clearInputs();
		setTarget(nextOpen ? { id: organization.id, name: organization.name } : null);
		setOpen(nextOpen);
	};

	const handleImport = async () => {
		if (busy.current || !canImport || !target || confirmation !== CONFIRMATION) return;

		if (!importFile || !importFile.name.toLowerCase().endsWith(".zbex")) {
			setError("Choose an encrypted Zerobyte export file (.zbex).");
			return;
		}

		if (importFile.size > CONFIG_TRANSFER_MAX_FILE_BYTES) {
			setError("Export file is too large. The maximum size is 10 MiB.");
			return;
		}

		if (
			exportPassphrase.length < CONFIG_TRANSFER_PASSPHRASE_MIN_LENGTH ||
			exportPassphrase.length > CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH
		) {
			setError(
				`Export passphrase must be between ${CONFIG_TRANSFER_PASSPHRASE_MIN_LENGTH} and ${CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH} characters.`,
			);
			return;
		}

		busy.current = true;
		setPending(true);
		setError(null);

		try {
			const encryptedConfig = await importFile.text();
			const result = await importConfig.mutateAsync({
				body: { encryptedConfig, exportPassphrase, replaceExisting: true, expectedOrganizationId: target.id },
			});

			setImportResult({ target, warnings: result.warnings });
			clearInputs();
			setOpen(false);
		} catch (cause) {
			setError(parseError(cause)?.message || "Failed to import configuration. Please try again.");
			setConfirmation("");
		} finally {
			busy.current = false;
			setPending(false);
		}
	};

	if (!canImport) return null;

	return (
		<div className="space-y-4">
			<Dialog open={open} onOpenChange={handleOpenChange}>
				<DialogTrigger asChild>
					<Button variant="outline">
						<Upload className="size-4" />
						Import encrypted config
					</Button>
				</DialogTrigger>
				<DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto" showCloseButton={!pending}>
					<DialogHeader>
						<DialogTitle>Erase and replace configuration for {target?.name}</DialogTitle>
						<DialogDescription>Import a passphrase-protected Zerobyte export (.zbex).</DialogDescription>
					</DialogHeader>

					<Alert variant="destructive">
						<AlertTriangle className="size-5" />
						<AlertTitle>Configuration for {target?.name} will be permanently erased</AlertTitle>
						<AlertDescription className="space-y-2">
							<p>
								This overwrites {target?.name}&apos;s repositories, volume sources, backup schedules,
								notification destinations, task history, and recovery key with the imported
								configuration. This cannot be undone.
							</p>
							<p>Export your current configuration and download its recovery key before continuing.</p>
							<p>
								Physical backup data and source files are retained. Accounts, sign-in settings, and
								other organizations are kept. Keep the old recovery key to access backups encrypted with
								it.
							</p>
						</AlertDescription>
					</Alert>

					<p className="text-sm text-muted-foreground">
						Stop active tasks and successfully unmount network volumes before importing. Retry unmounting
						any volumes in an error state. Idle directory sources can remain. Imported local paths require
						review; dependent schedules stay disabled until validated on this server.
					</p>

					<form onSubmit={(event) => event.preventDefault()} className="space-y-4">
						<div className="space-y-2">
							<Label htmlFor="settings-config-file">Encrypted export file</Label>
							<Input
								id="settings-config-file"
								type="file"
								accept=".zbex"
								onChange={(event) => setImportFile(event.target.files?.[0] ?? null)}
								disabled={pending}
							/>
						</div>

						<div className="space-y-2">
							<Label htmlFor="settings-export-passphrase">Export passphrase</Label>
							<SecretInput
								id="settings-export-passphrase"
								value={exportPassphrase}
								onChange={(event) => setExportPassphrase(event.target.value)}
								autoComplete="off"
								minLength={CONFIG_TRANSFER_PASSPHRASE_MIN_LENGTH}
								maxLength={CONFIG_TRANSFER_PASSPHRASE_MAX_LENGTH}
								disabled={pending}
							/>
							<p className="text-xs text-muted-foreground">
								Use the export passphrase, not your account password or APP_SECRET.
							</p>
						</div>

						<div className="space-y-2">
							<Label htmlFor="settings-import-confirmation">
								Type {CONFIRMATION} to confirm permanent erasure of {target?.name}
							</Label>
							<Input
								id="settings-import-confirmation"
								value={confirmation}
								onChange={(event) => setConfirmation(event.target.value)}
								autoComplete="off"
								disabled={pending}
							/>
						</div>

						{error && (
							<Alert variant="destructive">
								<AlertTitle>Configuration was not imported</AlertTitle>
								<AlertDescription>{error}</AlertDescription>
							</Alert>
						)}

						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								onClick={() => handleOpenChange(false)}
								disabled={pending}
							>
								Cancel
							</Button>
							<Button
								type="button"
								variant="destructive"
								onClick={handleImport}
								disabled={confirmation !== CONFIRMATION}
								loading={pending}
							>
								Erase current configuration and import
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>

			{importResult !== null && (
				<Alert variant={importResult.warnings.length ? "warning" : "default"}>
					<AlertTitle>Configuration imported for {importResult.target.name}</AlertTitle>
					<AlertDescription className="space-y-2">
						<p>Review imported sources and schedules, then download the imported recovery key.</p>
						{importResult.warnings.length > 0 && (
							<ul className="list-disc pl-5">
								{importResult.warnings.map((warning, index) => (
									<li key={`${index}-${warning}`}>{warning}</li>
								))}
							</ul>
						)}
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
