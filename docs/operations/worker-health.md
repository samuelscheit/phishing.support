# Worker health

Sign in as an operator and open **Health** at `/operator/health`. Select **Refresh** to compare snapshots. All times are UTC. Viewing the page never claims a job.

The custom Bun server supervises one worker. After recovery, the child sends a heartbeat every five seconds. The server keeps only the current snapshot in memory. Restarting it clears this history. Jobs and leases remain in SQLite. A development server running `next dev` has no supervisor. Setting `DISABLE_EMBEDDED_WORKER=true` deliberately disables the child.

## When work waits

| What you see | What to check |
| --- | --- |
| Starting or restarting | The child recovers expired leases and interrupted intake before polling. On essential startup failure it exits with code 1. The server retries after five seconds. If this repeats, check the displayed cause, worker logs, database path, migrations and disk space. |
| Heartbeat overdue | The server has received no heartbeat for a minute. Check the process and server exit logs. Lane activity is the last snapshot. |
| Queue unavailable | The server could not read SQLite. Fix database access before interpreting queue activity. |
| Idle or busy | An empty poll counts as a success. When every slot is occupied, a long job can keep the last poll unchanged. Compare slots and due times after refreshing. |
| Paused | Check the reason and deadline. A browser outage stops website visits. A model cooldown still allows other job types in a mixed lane. |
| Stalled | A job is eligible, a slot is free and the lane has gone at least a minute without a successful poll. Check the displayed job ID and the lane's error in the worker logs. A newly ready worker or newly free lane gets a full minute. |

The oldest eligible job is ordered by its due time, or by lease expiry for recoverable work. Scheduled retries, live locks, fair-share limits, paused job types and uncertain external deliveries are excluded. Check the provider receipt before considering another send. Never reset a lease to force a retry.

**Optional startup tasks** shows which listeners started, which maintenance passes completed and which features were disabled or failed. Check IMAP, relay and SMTP settings for the affected service. A successful start records initialization only. Later service errors appear in the worker logs.
