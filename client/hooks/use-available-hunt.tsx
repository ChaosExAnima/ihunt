import { useMutation } from '@tanstack/react-query';
import { useState, useCallback } from 'react';

import { HuntInviteModal } from '@/components/hunt/invite-dialog';
import { trpc } from '@/lib/api';

import { useInvalidate } from './use-invalidate';

export function useAvailableHunt() {
	const invalidate = useInvalidate();
	const { mutate } = useMutation(
		trpc.hunt.join.mutationOptions({
			onSettled() {
				invalidate([trpc.hunt.pathKey(), trpc.invite.pathKey()]);
			},
		}),
	);

	const [acceptedHunt, setAcceptedHunt] = useState<{
		huntId: number;
		inviteeIds: number[];
	} | null>(null);

	const handleAcceptHunt = useCallback(
		(huntId: number) => {
			// Errors are shown by the global mutation handler.
			mutate(
				{ huntId },
				{
					onSuccess({ invitees = [] }) {
						if (invitees.length) {
							setAcceptedHunt({
								huntId,
								inviteeIds: invitees,
							});
						}
					},
				},
			);
		},
		[mutate],
	);

	const handleCloseInviteModal = useCallback(() => {
		setAcceptedHunt(null);
	}, []);

	const modal = acceptedHunt ? (
		<HuntInviteModal
			huntId={acceptedHunt.huntId}
			inviteeIds={acceptedHunt.inviteeIds}
			onClose={handleCloseInviteModal}
		/>
	) : null;

	return {
		onJoin: handleAcceptHunt,
		inviteModal: modal,
	};
}
