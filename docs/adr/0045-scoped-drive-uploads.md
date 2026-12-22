# ADR 0045: A download node uploads only the parts a drive needs

- Status: accepted
- Date: 2026-12-18
- Amends: [ADR 0007](0007-download-nodes-dial-out-with-their-own-key.md), decision 3, upload authorization only

## Context

Some drives can recognize a complete file or individual parts from hashes. The remaining bytes normally go to a signed URL or a resumable upload session. Baidu Netdisk requires the account access token on each part request. Giving that token to a node would also let it act on other files in the account.

## Decision

1. The download node fetches the file and reports the hashes the destination requests. The instance asks the drive to reuse the file or parts it already holds. A challenge for a byte range goes back to the node. A confirmed file needs no upload grant.
2. For missing parts the instance issues a short-lived grant to upload directly to storage whenever the provider supports one. The node follows the provider's part size and ordering requirements. Account credentials stay on the instance.
3. Only the Baidu adapter can request a relay. The instance starts and commits the upload. It selects the upload host, rejects redirects and adds the account token. Each grant binds the node, user, download, storage, upload session, part number and exact length. It expires within 15 minutes and no later than the download grant or upload session. The Worker streams one part of at most 4 MiB at a time and records the provider's receipt. A retry can resend an unconfirmed part. A completed part cannot be replayed.
4. Saving a file from a share on the same drive is a separate storage operation. Ordinary downloads never invoke it.
5. UC and Quark's web sign-in want each part after the first signed with the SHA-1 state of the bytes before it. The node sends those states when it asks for part grants, because the part size is known only once the upload is open. A node that sends none is told to update.

## Consequences

- Existing nodes keep their current upload protocol for existing storages. Choosing a drive that needs new hashes or part acknowledgements requires a node that supports them.
- Baidu uploads consume Worker requests and pass through the instance. The Worker keeps no copy of the file. The node cannot choose an upstream address or see an account token.
- A download with a mixture of reused and uploaded files completes only when the instance has verified every file.
