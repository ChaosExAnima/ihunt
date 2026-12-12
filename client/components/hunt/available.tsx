import {
	HUNT_INVITE_MINUTES,
	HUNT_LOCKDOWN_MINUTES,
	HUNT_MAX_DANGER,
	SpotStatus,
} from '@ihunt/lib/constants';
import { MINUTE, SECOND } from '@ihunt/lib/formats';
import { SpotLockedSchema } from '@ihunt/lib/schemas';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleCheckBig, X } from 'lucide-react';
import { useCallback, useId, useMemo, useState } from 'react';

import { useHunterId } from '@/hooks/use-hunter';
import { useIntervalState } from '@/hooks/use-interval';
import { useInvalidate } from '@/hooks/use-invalidate';
import { trpc } from '@/lib/api';

import { HuntDisplayProps } from '.';
import { ConfirmDialog, ConfirmDialogProps } from '../confirm-dialog';
import { Button } from '../ui/button';
import { HuntBase } from './base';

export function HuntDisplayAvailable(props: HuntDisplayProps) {
	const { hunt, onAcceptHunt } = props;

	const { danger, spots, id: huntId } = hunt;

	const openSpots = spots.filter(
		(spot) => spot.state === SpotStatus.Empty,
	).length;
	const { data: canJoinAnyHunt = false } = useQuery(
		trpc.hunt.canJoinHunts.queryOptions(),
	);

	const currentHunterId = useHunterId();
	const inviteSpot = spots.find(
		(spot): spot is SpotLockedSchema =>
			currentHunterId === spot.hunterId && spot.state === SpotStatus.Locked,
	);
	const hasAccepted = spots.find(
		(spot) =>
			currentHunterId === spot.hunterId && spot.state === SpotStatus.Taken,
	);

	const canJoinHunt = canJoinAnyHunt && openSpots > 0;

	// Handlers
	const invalidate = useInvalidate();
	const handleAccept = useCallback(() => {
		onAcceptHunt?.(huntId);
		invalidate(trpc.hunt.pathKey());
	}, [huntId, onAcceptHunt, invalidate]);

	const { mutate: rejectInvite } = useMutation(
		trpc.invite.rejectInvite.mutationOptions({
			onSuccess() {
				invalidate(trpc.hunt.pathKey());
			},
		}),
	);
	const handleReject = useCallback(() => {
		rejectInvite({ huntId });
	}, [huntId, rejectInvite]);

	if (hasAccepted) {
		return (
			<HuntBase {...props}>
				<div className="flex justify-center gap-2">
					<Button
						className="rounded-full font-bold"
						onClick={handleAccept}
						variant="destructive"
					>
						<X />
						Leave hunt
					</Button>
				</div>
			</HuntBase>
		);
	}

	if (!canJoinHunt) {
		return (
			<HuntBase {...props}>
				{openSpots === 0 && <p className="text-center">No spots left</p>}
				{!canJoinAnyHunt && (
					<p className="text-center">Only one hunt at a time</p>
				)}

				<div className="flex justify-center gap-2">
					<Button className="rounded-full font-bold" disabled>
						<CircleCheckBig aria-label="Accept hunt" strokeWidth="3" />
						Join hunt
					</Button>
				</div>
			</HuntBase>
		);
	}

	return (
		<HuntBase {...props}>
			{inviteSpot && <HuntInvitePending spot={inviteSpot} />}

			<div className="flex justify-center gap-2">
				<HuntJoinButton
					danger={danger}
					onAccept={handleAccept}
					scheduledAt={hunt.scheduledAt}
				/>
				{inviteSpot && (
					<Button
						className="rounded-full font-bold"
						onClick={handleReject}
						variant="destructive"
					>
						<X />
						Decline
					</Button>
				)}
			</div>
		</HuntBase>
	);
}

function HuntInvitePending({ spot }: { spot: SpotLockedSchema }) {
	const invalidate = useInvalidate();
	const calculateRemainingTime = useCallback(() => {
		const minutes = Math.ceil(
			HUNT_INVITE_MINUTES - (Date.now() - spot.updatedAt.getTime()) / MINUTE,
		);
		if (minutes > 0) {
			return minutes;
		}
		invalidate(trpc.hunt.getHuntsBy.queryKey());
		return 0;
	}, [spot, invalidate]);
	const remainingTime = useIntervalState({
		cb: calculateRemainingTime,
		initial: 0,
		interval: 20 * SECOND,
	});

	let label = `${remainingTime} minutes`;
	if (remainingTime === 1) {
		label = 'a minute';
	} else if (remainingTime === 0) {
		label = 'seconds';
	}

	return (
		<p className="text-center">
			You have been invited to join this hunt!
			<br />
			You have {label} left to accept or decline.
		</p>
	);
}

function HuntJoinButton({
	danger,
	onAccept,
	scheduledAt,
}: {
	danger: number;
	onAccept: () => void;
	scheduledAt: Date | null;
}) {
	const checkLockedDown = useCallback(() => {
		const ts = scheduledAt?.getTime();
		const lockdownTS = Date.now() - HUNT_LOCKDOWN_MINUTES * MINUTE;
		return !!ts && ts <= lockdownTS;
	}, [scheduledAt]);
	const isLockedDown = useIntervalState({
		cb: checkLockedDown,
		initial: checkLockedDown(),
	});

	const [acceptedLockDown, setAcceptedLockdown] = useState(false);
	const handleAccept = useCallback(() => {
		if (danger === HUNT_MAX_DANGER && isLockedDown && !acceptedLockDown) {
			setAcceptedLockdown(true);
		} else {
			onAccept();
		}
	}, [danger, isLockedDown, acceptedLockDown, onAccept]);

	const id = useId();
	const dialogProps = useMemo(
		() =>
			({
				id,
				onConfirm: handleAccept,
				trigger: (
					<Button
						aria-controls={id}
						className="rounded-full font-bold"
						variant="success"
					>
						<CircleCheckBig aria-label="Accept hunt" strokeWidth="3" />
						Accept
					</Button>
				),
			}) satisfies ConfirmDialogProps,
		[handleAccept, id],
	);

	if (isLockedDown && !acceptedLockDown) {
		return (
			<ConfirmDialog {...dialogProps} title="Confirm joining hunt">
				Because this hunt is happening soon, once you accept this hunt you{' '}
				<strong>cannot</strong> cancel.
			</ConfirmDialog>
		);
	}

	if (danger === HUNT_MAX_DANGER) {
		return (
			<ConfirmDialog
				{...dialogProps}
				isDangerous
				title="Confirm maximum danger"
				noDescription
			>
				<p>
					This hunt is marked at the <strong>highest danger rating</strong>.
					Please confirm you understand and accept the risks.
				</p>
				<p className="text-muted mt-4 text-sm">
					By accepting this hunt, you agree that iHunt is not liable nor is able
					to provide support for any events which occur as a result of accepting
					this contract, including but not limited to: injury, maiming, death,
					murder, property damage, theft, breaking and entering, and grave
					desecration. You also understand that if this hunt is not completed
					iHunt may at their discretion terminate your account for inactivity.
				</p>
			</ConfirmDialog>
		);
	}

	return (
		<Button
			className="rounded-full font-bold"
			onClick={handleAccept}
			variant="success"
		>
			<CircleCheckBig aria-label="Accept hunt" strokeWidth="3" />
			Join hunt
		</Button>
	);
}
