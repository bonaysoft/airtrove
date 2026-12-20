# 0050 A refused release is passed over for a week

Status: Accepted

## Context

A request's download fails as refused when none of its files is the requested work
(`/problems/no-matching-files`) or its source will not serve it, and as stalled when its torrent
receives nothing. Automatic fulfilment passes such a release over, so that it does not download the
same magnet at every search: before that rule a film request downloaded one refused release
thirteen times in thirteen hours. The rule had no end. When the refusal was Airtrove's own mistake,
as when archive planning dropped files whose names carry a release group such as RARBG, the correct
release stayed excluded from its request after the mistake was fixed, and so did a torrent that
regained its seeders.

Two other ends were weighed. Ending a refusal when Airtrove's archive rules change needs a version
of those rules kept with each download, and covers neither a stalled torrent nor a source that
refused for a while. Letting a retry by hand clear refusals needs the retry to travel through the
queue to the run, and the decision of #536 that a manual retry still passes a refused release over
would have to be reversed.

## Decision

A refused or stalled download passes its release over for its request for seven days from the
failure, the download's last update (`REFUSAL_PASSES_OVER_MS` in `request-fulfilment.ts`). After
that the release is judged again like any other.

## Consequences

A release that is still wrong is downloaded at most once a week for a request, where the old loop
downloaded it every half hour. A release refused by a mistake since fixed comes back within a week
without anyone acting. An administrator who wants it sooner picks it by hand from the release
search.
