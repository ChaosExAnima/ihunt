import {
	HUNT_INVITE_MINUTES,
	HUNT_MAX_DANGER,
	SpotStatus,
} from '@ihunt/lib/constants';
import { isScheduleLockedDown, MINUTE, SECOND } from '@ihunt/lib/formats';
import { SpotLockedSchema } from '@ihunt/lib/schemas';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CircleCheckBig, X } from 'lucide-react';
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from 'react';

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
		trpc.hunt.canJoinHunts.queryOptions({ huntId }),
	);

	const currentHunterId = useHunterId();
	const inviteSpot = spots.find(
		(spot): spot is SpotLockedSchema =>
			currentHunterId === spot.hunterId &&
			spot.state === SpotStatus.Locked,
	);
	const hasAccepted = spots.find(
		(spot) =>
			currentHunterId === spot.hunterId &&
			spot.state === SpotStatus.Taken,
	);

	// An invited hunter can always respond to their own invite.
	const canJoinHunt = !!inviteSpot || (canJoinAnyHunt && openSpots > 0);

	const checkInviteExpired = useCallback(
		() =>
			!!inviteSpot &&
			Date.now() - inviteSpot.updatedAt.getTime() >=
				HUNT_INVITE_MINUTES * MINUTE,
		[inviteSpot],
	);
	const inviteExpired = useIntervalState({
		cb: checkInviteExpired,
		initial: checkInviteExpired(),
		interval: 5 * SECOND,
	});

	const checkLockedDown = useCallback(
		() => isScheduleLockedDown(hunt.scheduledAt),
		[hunt.scheduledAt],
	);
	const isLockedDown = useIntervalState({
		cb: checkLockedDown,
		initial: checkLockedDown(),
	});

	// Handlers
	const invalidate = useInvalidate();
	const handleAccept = useCallback(() => {
		onAcceptHunt?.(huntId);
		invalidate(trpc.hunt.pathKey());
	}, [huntId, onAcceptHunt, invalidate]);

	const { mutate: leaveHunt, isPending: isLeaving } = useMutation(
		trpc.hunt.leave.mutationOptions({
			onSettled() {
				invalidate([trpc.hunt.pathKey(), trpc.invite.pathKey()]);
			},
		}),
	);
	const handleLeave = useCallback(() => {
		leaveHunt({ huntId });
	}, [huntId, leaveHunt]);

	if (hasAccepted) {
		return (
			<HuntBase {...props}>
				{isLockedDown && (
					<p className="text-center">
						This hunt is starting soon, so you can&apos;t leave it.
					</p>
				)}
				<div className="flex justify-center gap-2">
					<Button
						className="rounded-full font-bold"
						disabled={isLeaving || isLockedDown}
						onClick={handleLeave}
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
				{openSpots === 0 && (
					<p className="text-center">No spots left</p>
				)}
				{!canJoinAnyHunt && (
					<p className="text-center">Only one hunt at a time</p>
				)}

				<div className="flex justify-center gap-2">
					<Button className="rounded-full font-bold" disabled>
						<CircleCheckBig
							aria-label="Accept hunt"
							strokeWidth="3"
						/>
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
					disabled={inviteExpired}
					onAccept={handleAccept}
					scheduledAt={hunt.scheduledAt}
				/>
				{inviteSpot && (
					<Button
						className="rounded-full font-bold"
						disabled={isLeaving}
						onClick={handleLeave}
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
	const calculateRemainingTime = useCallback(
		() =>
			Math.max(
				0,
				Math.ceil(
					HUNT_INVITE_MINUTES -
						(Date.now() - spot.updatedAt.getTime()) / MINUTE,
				),
			),
		[spot],
	);
	const remainingTime = useIntervalState({
		cb: calculateRemainingTime,
		initial: calculateRemainingTime(),
		interval: 5 * SECOND,
	});

	// Refresh once when the invite expires.
	const refreshed = useRef(false);
	useEffect(() => {
		if (remainingTime === 0 && !refreshed.current) {
			refreshed.current = true;
			invalidate([trpc.hunt.pathKey(), trpc.invite.pathKey()]);
		}
	}, [remainingTime, invalidate]);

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
	disabled,
	onAccept,
	scheduledAt,
}: {
	danger: number;
	disabled?: boolean;
	onAccept: () => void;
	scheduledAt: Date | null;
}) {
	const checkLockedDown = useCallback(
		() => isScheduleLockedDown(scheduledAt),
		[scheduledAt],
	);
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
						disabled={disabled}
						variant="success"
					>
						<CircleCheckBig
							aria-label="Accept hunt"
							strokeWidth="3"
						/>
						Accept
					</Button>
				),
			}) satisfies ConfirmDialogProps,
		[disabled, handleAccept, id],
	);

	if (isLockedDown && !acceptedLockDown) {
		return (
			<ConfirmDialog {...dialogProps} title="Confirm joining hunt">
				Because this hunt is happening soon, once you accept this hunt
				you <strong>cannot</strong> cancel.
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
					This hunt is marked at the{' '}
					<strong>highest danger rating</strong>. Please confirm you
					understand and accept the risks.
				</p>
				<p className="text-muted mt-4 text-sm">
					By accepting this hunt, you agree that iHunt is not liable
					nor is able to provide support for any events which occur as
					a result of accepting this contract, including but not
					limited to: injury, maiming, death, murder, property damage,
					theft, breaking and entering, and grave desecration. You
					also understand that if this hunt is not completed iHunt may
					at their discretion terminate your account for inactivity.
				</p>
			</ConfirmDialog>
		);
	}

	return (
		<Button
			className="rounded-full font-bold"
			disabled={disabled}
			onClick={handleAccept}
			variant="success"
		>
			<CircleCheckBig aria-label="Accept hunt" strokeWidth="3" />
			Join hunt
		</Button>
	);
}
