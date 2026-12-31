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

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/scrxptedXx/keep-it)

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

The data file is a single local JSON file. Run only one server instance against it. Two servers that share the same file will overwrite each other's changes.

## Tests

```bash
npm test
```

The tests start their own server on a free port with a temporary data file. They do not touch `data.json`.

## Deploy

The app is one Node process. It keeps all data in the JSON file at `KEEPIT_DATA`. It does not need a database.

### Render (Blueprint)

Render can read `render.yaml` and create the service for you. The file sets:

- runtime `node`, start command `node server.js`
- `HOST=0.0.0.0`, `KEEPIT_PORT=10000` (Render's default port), `KEEPIT_DATA=/var/data/data.json`
- a 1 GB persistent disk at `/var/data`

Steps:

1. Put this project in a Git repository on GitHub, GitLab or Bitbucket.
2. In Render, click **New** → **Blueprint** and pick the repository, or open the Deploy to Render button above.
3. Check the plan and click **Apply**. Render creates the service and the disk.

**Cost:** a persistent disk needs a paid instance type. Free web services cannot use disks. The Blueprint uses `plan: 0.5c-512mb`, Render's smallest paid plan. Without a disk, the data file is lost on each deploy and restart. A disk-backed service runs as one instance only and has a short stop-start gap during deploys. That is fine for a friends' league.

Render also sets a `PORT` variable. This app ignores it and reads `KEEPIT_PORT` instead, so the Blueprint sets `KEEPIT_PORT=10000`.

### Docker

```bash
docker build -t keep-it .
docker run -d -p 3456:3456 -v keepit-data:/data --name keep-it keep-it
```

Open http://127.0.0.1:3456. The named volume `keepit-data` keeps the data file across container restarts. The image runs as the unprivileged `node` user and stores data in `/data/data.json`.

## Limits

- Accounts are local to one server. There is no email or password reset; a forgotten password cannot be recovered.
- The app has no camera or photo proof. Friends trust each other's check-ins.
- Passwords are hashed with scrypt. Login has a rate limit: after 10 wrong tries in 10 minutes from one address, login is blocked for a while.
