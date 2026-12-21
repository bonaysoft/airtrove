package protocol

const (
	TypeNodeHello         = "node.hello"
	TypeCloudWelcome      = "cloud.welcome"
	TypeJoinRequest       = "join.request"
	TypeJoinResult        = "join.result"
	TypeDetachRequest     = "detach.request"
	TypeAttachmentRevoked = "attachment.revoked"
	TypeUsageReport       = "usage.report"
	TypeTaskStart         = "task.start"
	TypeTaskReleased      = "task.released"
)

const (
	TaskStateRunning = "running"
	TaskStatePaused  = "paused"
)

const (
	ReleasedUnknownAttachment   = "unknown_attachment"
	ReleasedInstanceUnreachable = "instance_unreachable"
	ReleasedClaimTimeout        = "claim_timeout"
	ReleasedRefused             = "refused"
)
