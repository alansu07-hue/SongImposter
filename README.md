# Imposter Queue

A party game: everyone secretly queues songs, then guesses who picked each one.

## Run on a computer (same Wi-Fi)
1. Install Node.js 18 or newer.
2. In this folder run `npm start`.
3. Phones open `http://<computer's local IP>:3000`.

## Put it online
1. Upload these files to a new GitHub repository.
2. On a Node host such as Render, create a web service from that repository.
3. Build command: `npm install`. Start command: `npm start`.
4. Share the link it gives you.

## Rules
- 3 to 12 players, up to 2 songs each.
- The song's owner is the imposter. They vote too, as a bluff.
- Correct guess: 1 point. Imposter: 1 point per voter fooled.
- The host's phone plays the 30-second preview.

Games live in memory, so restarting the server ends them. If the host leaves, start a new room.
