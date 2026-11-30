# after-2 (attempt 1) — invalid for comparison

The run never left `reviewing`. Both worker sessions failed at sandbox initialization with:

```
Error: Invalid additional writable directory "/tmp/ab-runs/after-2/repo/.git":
use the physical directory path "/private/tmp/ab-runs/after-2/repo/.git";
symlinked grants are not supported
```

The harness passed a symlinked (`/tmp`) grant. This is a harness fault, not a product difference.
Kept per the capture protocol; excluded from the 3-run comparison. The rerun uses the physical path.
