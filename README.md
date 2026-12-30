# Ultra Mega Proxy (UMP)

A small web proxy. You type an address, UMP's server fetches the site, and you browse it inside UMP. It has no dependencies.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```
npm start
```

Open http://localhost:8080.

| Setting | Default | What it does |
| --- | --- | --- |
| `PORT` | `8080` | Port to listen on |
| `HOST` | `127.0.0.1` | `0.0.0.0` lets other devices on your network use UMP |
| `UMP_ALLOW_PRIVATE` | off | `1` lets UMP open private addresses, for testing |

Run the tests with `npm test`.

## How it works

1. `https://example.com/page` becomes `/p/https/example.com/page`.
2. `server.js` fetches the real page.
3. `lib/rewrite.js` changes the links, images and styles in it to `/p/...` URLs.
4. `public/shim.js` runs inside the page and does the same for URLs made by JavaScript.
5. `lib/guard.js` refuses private addresses, so nobody can use UMP to reach your router.

## What doesn't work

- **Logins.** UMP drops cookies on purpose. All sites share UMP's address, so keeping cookies safely separate is hard.
- **WebSockets**, so no live chat or online games.
- **Some JavaScript-heavy sites.** Sites that read the browser's address to pick a page see UMP's address and may show "not found". crates.io does this.
- **Sites with bot checks**, and most big video sites.

## Safety

- UMP has **no password**. Don't put it on the public internet: strangers would use it, and their traffic would come from your address.
- UMP is not a VPN. Sites see the address of the machine running UMP. If that's your own PC, they see your normal address.
- Whoever runs a proxy can see everything that goes through it, so don't enter passwords.
