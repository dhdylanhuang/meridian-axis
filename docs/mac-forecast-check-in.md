# Mac forecast check-in

The Meridian tab displays the server’s receipt time for the most recent authenticated Mac check-in. On a new installation it displays “Awaiting the first Mac check-in.” A missing status service displays “Mac check-in status unavailable.” A receipt establishes that the Mac successfully downloaded and validated the broker input panel before checking in. When available, the tab also reports matched and missing sessions, the latest match and the number of matured five-session pairs. Each full input read archives the validated panel with its UTC receipt time under the Mac user’s Application Support/Meridian AXIS/forecast-panels directory. Files are owner-readable and owner-writable. Earlier marks in the first download are retrospective. Idle polls do not create files. Training and forecasting have separate lifecycles.

## Configure the runner

Deploy the gateway and backing status service first. Use a dedicated 43-character unpadded base64url secret generated from 32 random bytes for the gateway binding `FORECAST_RUNNER_TOKEN`. In macOS Keychain Access, create a generic password item in the runner user’s login keychain. Set the item name to `Meridian AXIS forecast runner`, the account name to the exact HTTPS gateway origin without a trailing slash, and the password to the same secret. Use a secure entry prompt when provisioning the gateway secret. Keep it out of shell history and the launch agent file.

From the repository root on the Mac, set the actual signed-in AXIS origin and test one check-in. The example hostname is a placeholder.

~~~sh
axis_origin='https://axis.example'
python3 tools/forecast_check_in.py --origin "$axis_origin"
~~~

The sender uses macOS Keychain and the Python standard library. It has a 20-second network timeout and sends the credential only to the configured HTTPS origin. The server determines the timestamp. Open The Meridian and confirm the London-time receipt. If macOS prompts, grant Keychain access according to the runner user's local policy. When the keychain is locked or the credential is unavailable, the sender exits unsuccessfully.

## Schedule at login

Use a stable checkout and Python installation accessible to the LaunchAgent. From that checkout, generate the following per-user job. The command writes the plist to the logged-in user’s LaunchAgents directory.

~~~sh
mkdir -p "$HOME/Library/LaunchAgents"
agent_file="$HOME/Library/LaunchAgents/dev.meridian.axis.forecast-check-in.plist"
python3 tools/forecast_check_in.py --origin "$axis_origin" --print-launch-agent > "$agent_file"
plutil -lint "$agent_file"
launchctl bootstrap "gui/$(id -u)" "$agent_file"
~~~

The **Five-session relative forecast** section in The Meridian includes a **Run forecast check** button. A signed-in member can queue one shadow forecast run. Both members see the pending state; a queued request is picked up by the Mac during its next ten-minute poll while logged in and awake. The completed check downloads the eligible input panel and sends the receipt. The tab refreshes the queue state while open.

While logged in and awake, launchd checks every ten minutes. The sender posts for the latest weekday slot after 22:05 UTC and retries after a failed attempt. Once the slot is complete, it checks the small pending endpoint at each wake and fetches inputs only for requested checks. It keeps the accepted slot date under the user's Application Support directory. On wake it sends one current heartbeat for the latest due slot. Earlier missed evenings stay missed. A manually invoked command without `--scheduled` sends immediately. A receipt lost in transit can produce another heartbeat on retry.

To inspect the job use `launchctl print "gui/$(id -u)/dev.meridian.axis.forecast-check-in"`. To unload it use `launchctl bootout "gui/$(id -u)" "$agent_file"`; removing the plist separately prevents automatic loading on a later login. Reissue the gateway secret and update its Keychain item together when rotating credentials.

The gateway also needs a private `FORECAST_PAIR_JSON` binding. Its value is a JSON object with `holding` and `benchmark` keys, each containing the broker ticker and corresponding ISIN. Keep actual portfolio identifiers in private configuration. The runner may retrieve only the configured pair. Levels are already quoted in GBP per share and arrive on the reviewed broker capture grid. The coverage count uses matching endpoints five scheduled sessions apart. It establishes observed price availability; corporate-action review remains a separate step before a label becomes usable for modelling.

## Shadow forecasts

The Mac fits a standardised L2 logistic model in Rust. Its four features are one-, five- and twenty-session relative log momentum and twenty-session relative volatility. Weekly model parameters, input digests, dated issues and subsequent outcomes persist in the Mac’s SQLite ledger. The existing authenticated receipt publishes the latest issue, latest settled forecast and a separate historical replay to members. A full check-in can record a dated abstention. The live issue window is the capture evening after 22:00 UTC and before midnight UTC. Repeated runs preserve the first decision for the session.

Install broker_forecast.py and price_only_baseline.py alongside forecast_check_in.py. Compile the native helper with the following command and install it as axis-forecast-fit in the user’s Meridian AXIS Application Support directory.

~~~sh
rustc --edition=2021 -O rust/forecast/main.rs -o axis-forecast-fit
python3 tools/broker_forecast.py HOLDING.csv BENCHMARK.csv --issue YYYY-MM-DD --fit-binary ./axis-forecast-fit
~~~

Historical replay accepts same-currency CSV files with Date and Close columns. Use two instruments on the same complete exchange calendar. Save the command’s JSON output as historical-replay.json in the runner directory. Dates and outcome refer to historical observation sessions. Historical data vintages may include later corrections.

The forecast input service checks each pinned listing against the digest-verified, fixed-cutoff GBP holding record. It compares per-share prices and quantities with the preceding scheduled mark and reads retained non-trade fill revisions. A reported STOCK_SPLIT excludes the affected session. When the net signed quantity of the latest matching broker trade fills exactly explains the change between adjacent captures, the price remains eligible subject to the other checks. Fills inside a capture window remain ambiguous. Other corporate actions, unexplained quantity changes and absolute single-session price moves of 20% or more also require review. The 20% threshold is a screening choice. A missing mark stays on the grid. An unavailable event scan or order-history watermark more than 24 hours behind a capture blocks automatic clearance. This review describes the available broker evidence and cannot certify complete corporate-action history.

The Mac masks excluded rows before feature generation, fitting, baseline calculation and settlement. Existing optional manual spans in comparable-prices.json can further restrict the sample. Prior issues keep their original decisions. Open **Broker price review** to see the number of comparable sessions, eligible training examples and dated exceptions for each listing.
