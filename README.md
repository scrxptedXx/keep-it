# Keep It

A small competitive app for New Year resolutions. Each person sets one goal. Each day, the app asks: did you keep it? Friends join the same league, and the league board shows who keeps going and who quits.

## Rules

- Keep your resolution on a day and check in: **+10 points**. Your streak grows.
- Miss a day after you start: **−5 points**. Your streak goes back to 0.
- The highest score wins. The lowest score loses the stake the league agreed on.

You can set or change your goal at any time. Days before you set your goal are not counted.

## Run it on your computer

You need Node.js 22 or newer. The app has no dependencies, so there is nothing to install.

```bash
npm start
```

Open http://127.0.0.1:3456 in a browser.

## Play with friends

1. Sign up and click **Create league**. Give the league a name and, if you want, a stake for last place.
2. Send the 6-letter invite code to your friends.
3. Each friend signs up and clicks **Join**, then enters the code.
4. Each person sets one resolution and checks in every day.

If a friend joins from another computer or phone, the app must run on an address they can reach. See [Deploy](#deploy).

## Settings

Each request from the browser sends the user's local date. The day boundary is therefore the user's own midnight, not the server's.

- **League owner** can change the league name and stake. If the owner leaves, the earliest member becomes the owner.
- **Any member** can leave the league. An empty league is deleted.
- **Account**: change password (signs out other devices) or delete the account.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `KEEPIT_PORT` | `3456` | Port the server listens on. |
| `HOST` | `127.0.0.1` | Network address to bind. Use `0.0.0.0` on a server or in Docker. |
| `KEEPIT_DATA` | `./data.json` | Path to the JSON data file. |
| `KEEPIT_TRUST_PROXY` | off | Set to `1` behind a proxy that adds `X-Forwarded-For` (like Railway). The app then takes the visitor address from that header for the login limit, and marks the session cookie `Secure` when `X-Forwarded-Proto` is `https`. |

The data file is a single local JSON file. Run only one server instance against it. Two servers that share the same file will overwrite each other's changes.

## Tests

```bash
npm test
```

The tests start their own server on a free port with a temporary data file. They do not touch `data.json`.

## Deploy

The app is one Node process. It keeps all data in the JSON file at `KEEPIT_DATA`. It does not need a database.

### Railway (free)

Railway can host the app for $0. The Free plan needs no credit card. It gives $5 of usage each month, up to 0.5 GB RAM, and one 0.5 GB volume that keeps the data file.

1. Create a free Railway account at <https://railway.com> (GitHub or email) and install the Railway CLI (<https://docs.railway.com/guides/cli>).
2. In this folder, run:

```bash
railway login
railway init --name keep-it
railway add --service keep-it
railway volume add --mount-path /data
railway variable set --skip-deploys "HOST=0.0.0.0" "KEEPIT_PORT=8080" "KEEPIT_DATA=/data/data.json" "KEEPIT_TRUST_PROXY=1"
railway up -y
railway domain --port 8080
```

`railway domain` prints the public address, like `https://keep-it-production-xxxx.up.railway.app`. Open that address and send it to your friends.

On Windows with Git Bash, put `MSYS_NO_PATHCONV=1` before the `railway volume add` and `railway variable set` commands. Without it, Git Bash changes `/data` into a Windows path.

What you should know:

- Railway builds the app with Railpack. Railpack reads `package.json` and runs `npm start`, which is `node server.js`.
- `.railwayignore` keeps the Dockerfile and tests out of the upload. Railway runs the app as root, so the volume at `/data` is writable. Do not deploy the Dockerfile to Railway: the image runs as the unprivileged `node` user, which cannot write to a Railway volume.
- Railway sets `PORT=8080`. The app reads `KEEPIT_PORT` instead, so set `KEEPIT_PORT=8080` as shown above.
- `KEEPIT_TRUST_PROXY=1` tells the app it is behind Railway's proxy. The login limit then uses the real visitor address, and the session cookie gets the `Secure` flag on HTTPS.
- To ship a later change, run `railway up -y` again in this folder. The Railway service gets a local upload, not a GitHub link, so a GitHub commit alone does not redeploy it.
- On the Free plan, the service sleeps after 5-10 minutes with no outbound traffic and wakes on the next request. The data file stays on the volume. If the first visit fails, wait a few seconds and reload.
- New Railway accounts start on a 30-day trial, with no sleep. When the trial ends, the service stops. Open <https://railway.com/workspace/plans>, click **Downgrade to Free** and confirm. You do not need a card. If the service does not come back by itself, run `railway up -y` again. The Free plan has no end date.
- If the $5 monthly usage credit runs out, the service stops until the next month. The volume keeps the data.

### Docker

```bash
docker build -t keep-it .
docker run -d -p 3456:3456 -v keepit-data:/data --name keep-it keep-it
```

Open http://127.0.0.1:3456. The named volume `keepit-data` keeps the data file across container restarts. The image runs as the unprivileged `node` user and stores data in `/data/data.json`.

## Limits

- Accounts are local to one server. There is no email or password reset; a forgotten password cannot be recovered.
- The app has no camera or photo proof. Friends trust each other's check-ins.
- Passwords are hashed with scrypt. Login has a rate limit: after 10 wrong tries in 10 minutes from one address, login is blocked for a while. Behind a proxy, set `KEEPIT_TRUST_PROXY=1` so the limit sees the real address and not the proxy's.
