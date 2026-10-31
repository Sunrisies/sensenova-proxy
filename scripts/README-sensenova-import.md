# SenseNova Token Import Script

This Windows-only helper reads the current account's authorization from SenseNova's own Chrome session and prints the account ID and tokens as JSON. It does not ask for or store the account password.

## Run

1. Run `node scripts/import-sensenova-account.mjs` from the project directory.
2. In the Chrome window it opens, sign in to the SenseNova console. The script detects login and prints the JSON automatically.
3. Copy the three values into the matching endpoint authorization fields in the local proxy.

Chrome keeps this helper's profile under `%LOCALAPPDATA%\SenseNova-Token-Importer\ChromeProfile`, so subsequent runs can reuse its sign-in sessions. Use `SENSENOVA_PROXY_URL` to change the local proxy URL or `SENSENOVA_CDP_PORT` to change the Chrome debugging port.

The helper reads and decrypts the console's `NOVA_AUTH:nova:login` browser storage entry locally. Tokens are printed to the terminal, so avoid sharing terminal logs or screenshots containing the output. The proxy encrypts credentials when they are saved through its authorization form.
