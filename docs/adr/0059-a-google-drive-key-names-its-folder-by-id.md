# 0059 A Google Drive key names its folder by id

Status: Accepted

## Context

The library keeps each stored file by its key, and for other drives that key carries the storage's prefix. A Google Drive storage instead resolves a key relative to the folder chosen in Admin › Storages, so changing that folder made every file already in the library look in the wrong place and stop playing (#998).

A Drive folder cannot be named by a path: names repeat under one parent, and a folder on a shared drive has no path from the root.

## Decision

**A Google Drive key starts with `folder-id:<Drive folder id>/`, or `folder-id:root/` for My Drive's root.** Airtrove never writes `:` in an archived name, so the marker cannot be a folder it made. Every gateway operation that takes a key or path starts from the folder in the key, falling back to the storage's folder for an old-form key without a marker.

**What people and nodes are shown never carries the marker**, except the media source `Path` that airfin-core gives Jellyfin clients, which is the stored path; the database and play tickets keep the marked key. A migration prefixes existing Drive rows with their storage's folder id, and a key that already starts with `folder-id:` is left as it is.

**A folder change changes the scan scope**, so a scan already running with the old keys is refused and a new scan relists the folder.

## Consequences

- Files already in the library keep playing after a Drive storage's folder changes, and new archives go to the new folder.
- Deleting a stored file deletes it from the folder in its key, never from a file at the same path in the new folder.
- Old-form keys still resolve in the storage's current folder.
