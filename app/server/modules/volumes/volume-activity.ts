const activeOperations = new Map<string, number>();

export const hasActiveVolumeOperations = (organizationId: string) => activeOperations.has(organizationId);

export const withVolumeOperation = async <T>(organizationId: string, operation: () => Promise<T>): Promise<T> => {
	activeOperations.set(organizationId, (activeOperations.get(organizationId) ?? 0) + 1);

	try {
		return await operation();
	} finally {
		const remaining = (activeOperations.get(organizationId) ?? 1) - 1;

		if (remaining === 0) {
			activeOperations.delete(organizationId);
		} else {
			activeOperations.set(organizationId, remaining);
		}
	}
};
