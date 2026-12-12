import { HUNT_INVITE_MINUTES } from '@ihunt/lib/constants';
import { HunterSchema } from '@ihunt/lib/schemas';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useInvalidate } from '@/hooks/use-invalidate';
import { trpc } from '@/lib/api';

import { Avatar } from '../avatar';
import { ConfirmDialog } from '../confirm-dialog';

interface HuntInviteModalProps {
	huntId: number;
	inviteeIds: number[];
	onClose?: () => void;
}

export function HuntInviteModal({
	huntId,
	inviteeIds,
	onClose,
}: HuntInviteModalProps) {
	const { data: group } = useQuery(trpc.hunter.getGroup.queryOptions());

	const { availableHunters, unavailableHunters } = useMemo(() => {
		const groupHunters = group?.hunters ?? [];
		if (!groupHunters.length || !inviteeIds) {
			return {};
		}

		const availableHunters: HunterSchema[] = [];
		const unavailableHunters: HunterSchema[] = [];
		for (const hunter of groupHunters) {
			if (inviteeIds.includes(hunter.id)) {
				availableHunters.push(hunter);
			} else {
				unavailableHunters.push(hunter);
			}
		}
		return { availableHunters, unavailableHunters };
	}, [inviteeIds, group?.hunters]);

	const invalidate = useInvalidate();
	const { mutate } = useMutation(
		trpc.invite.sendInvitesToGroup.mutationOptions({
			onSuccess() {
				invalidate([trpc.hunt.pathKey(), trpc.invite.pathKey()]);
				onClose?.();
			},
		}),
	);
	const handleSend = useCallback(() => {
		mutate({ huntId });
	}, [huntId, mutate]);

	if (!availableHunters?.length && !unavailableHunters?.length) {
		return null;
	}

	return (
		<ConfirmDialog
			noDescription
			onCancel={onClose}
			onConfirm={handleSend}
			open
			title="Invite your group"
		>
			<p>Invite the rest of your group?</p>
			<ul className="flex gap-2">
				{availableHunters.map((hunter) => (
					<li key={hunter.id}>
						<Avatar hunter={hunter} />
					</li>
				))}
				{unavailableHunters.map((hunter) => (
					<li className="opacity-50" key={hunter.id}>
						<Avatar hunter={hunter} />
					</li>
				))}
			</ul>
			<p className="text-muted">
				Your group will have {HUNT_INVITE_MINUTES} minutes to accept or
				decline the hunt.
			</p>
		</ConfirmDialog>
	);
}
