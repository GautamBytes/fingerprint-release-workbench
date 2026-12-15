# Local verification

Build and start the server as described in the README. Use a separate FP_WORKBENCH_DB for rehearsals and choose **Reset demo** before the first step. All orders and model outcomes are simulated.

1. **Fraud scores** · Payment Fraud is held. Inspect the five linked iOS events, close the dialog, and try to approve. The server should refuse the promotion. Reverse the dispute, verify the original snapshot and create a new one to compare outcomes. The separate Account Takeover review still allows approval.
2. **SDK upgrade** · Run the v3 baseline and test v4. Checkout succeeds even though the legacy queue loses the match. Select the corrected adapter. Confirm that a fresh run is required and run mixed traffic. Both versions should match their queue events. Expand the payload inspector for the field paths.
3. **Agent receipts** · Approve the $288 cart, add the $45 warranty and submit checkout. The resulting $333 cart must require fresh approval. Approve it and send two requests. They should return one order ID and one saved order. In a fresh demo, advance the clock or revoke a signed approval to test both rejection paths.

Reset restores the original review, clears the checkout history and returns to the first tab.
