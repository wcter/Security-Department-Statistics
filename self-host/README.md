# Run the collector on your own machine

Checks the group every 10 minutes from any Linux machine that is always on, such as a Raspberry Pi. It uses almost no resources: about 40 small requests per check.

You need `git` and Node 20 or newer. On Debian 13:

```bash
sudo apt install -y git nodejs
```

Then download the installer and run it. It does not need `sudo`.

```bash
curl -fsSLO https://raw.githubusercontent.com/wcter/Security-Department-Statistics/main/self-host/install.sh
```

```bash
bash install.sh
```

The first run prints a public key and a link. Add the key to the repository with **Allow write access** ticked, then run `bash install.sh` again. That key can write to this one repository and nothing else.

Finally, let it keep running while you are logged out:

```bash
sudo loginctl enable-linger "$USER"
```

## Checking on it

```bash
systemctl --user list-timers security-stats
```

```bash
journalctl --user -u security-stats -n 40
```

## Stopping it

```bash
bash install.sh --remove
```

GitHub's own schedule takes over again within 90 minutes. To revoke access, delete the key under the repository's **Settings, Deploy keys**.
