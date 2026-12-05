# Genius Lyrics for Spotify

Read Genius lyrics while Spotify plays. When matching timestamps are available, the lyrics view highlights the current line and scrolls to it. Select a timed line to jump to that part of the song. Manual scrolling pauses auto-scroll for four seconds.

There are two ways to use this project on Windows:

- **Standalone:** Keep the stock Spotify desktop app. Read lyrics in a separate browser tab. No Spicetify required.
- **In Spotify:** Use Spicetify to add a **G** button to the Spotify desktop player controls.

Neither mode works with the Spotify web player or mobile app. This project is not affiliated with Spotify, Genius, or Spicetify.

## Before you start

1. Install [Spotify for Windows](https://www.spotify.com/download/windows/) and [Node.js 22 or later](https://nodejs.org/en/download). You do not need to install npm packages or create an API key.
2. Select **Code > Download ZIP** on GitHub and extract the ZIP. Open PowerShell in the folder that contains `relay.mjs`.

## Run without Spicetify

1. Play a song in the Spotify desktop app.
2. Run the command below. Open the full link that the terminal prints, including the part after `#`. Keep the terminal open.

   ```powershell
   node .\relay.mjs --standalone
   ```

The page follows the Spotify track that Windows reports. It uses LRCLIB or timestamps that you mark in the page. Click-to-seek works when Spotify allows Windows media controls to seek. Keep the lyrics tab in view for live updates. Close the tab and stop the relay to exit.

## Install in Spotify with Spicetify

- Follow the [Spicetify setup guide](https://spicetify.app/docs/getting-started/) before adding the extension.
- Run these commands to add the extension:

  ```powershell
  $spicetify = (Get-Command spicetify -ErrorAction SilentlyContinue).Source
  if (-not $spicetify) { $spicetify = Join-Path $env:LOCALAPPDATA 'spicetify\spicetify.exe' }
  $extensionDir = Join-Path (& $spicetify path userdata) 'Extensions'
  New-Item -ItemType Directory -Path $extensionDir -Force | Out-Null
  Copy-Item -LiteralPath .\genius-lyrics.js -Destination $extensionDir
  & $spicetify config extensions genius-lyrics.js
  & $spicetify apply
  ```

- Start the local relay. Keep this PowerShell window open while you use Genius lyrics:

  ```powershell
  node .\relay.mjs
  ```

- Close and reopen Spotify. Play a song, then select the **G** icon next to the microphone.

## Use the lyrics panel

- Select **Use Spotify lyrics** to switch back to the built-in lyrics for the current song.
- If the extension cannot find timestamps, select **Sync this song**. Play the song from the beginning and select **Mark line** when each line starts. Use **Undo** to remove the last mark. The extension saves the timestamps on this device when you mark the last line.
- If Spotify cannot reach the relay, check that the terminal shows `http://127.0.0.1:48761`. If Spotify asks for local network access, allow it. In the lyrics panel, select **Try again**.
- If the **G** icon is missing after a Spotify update, follow the [Spicetify setup guide](https://spicetify.app/docs/getting-started/) to reapply Spicetify.

## Data and resource use

The local relay listens on `127.0.0.1`. It requests lyrics from `genius.com` each time you open the panel or change songs. If Genius does not return usable lyrics, the relay can request a copy from `dumb.artemislena.eu`. The panel labels that copy because it can contain older lyrics.

For timestamps, Spicetify mode checks local files and Spotify first. Both modes can send the song title, artist, and duration to [LRCLIB](https://lrclib.net/). Neither mode sends your Spotify token to Genius, the mirror, or LRCLIB. The audio alignment script runs only when you start it.

## Generate timestamps from a local audio file

This step is optional and applies only to Spicetify mode. The script compares a local copy of the full recording with the Genius lyrics. It does not upload the audio or record Spotify. It saves a result only if it matches at least 80% of the lyric lines.

1. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) and [FFmpeg](https://ffmpeg.org/download.html). Start the relay.
2. Download `aligner-int8.onnx` and `vocab.json` from the [pinned alignment model revision](https://huggingface.co/redbaty/ytm-lyrics-aligner/tree/5a75dac46091289a9040ac88fca5cf288ea85699). Put both files in the same folder.
3. Replace the example values with the Genius song path, the Spotify track ID, and the exact track duration in milliseconds. The track ID is the part of the Spotify track URL after `/track/` and before `?`.

   ```powershell
   $trackId = 'REPLACE_WITH_TRACK_ID'
   $durationMs = 180000
   uv run --no-project --python 3.12 --with 'numpy<3' --with 'onnxruntime==1.26.0' --with 'transformers==5.20.2' --with beautifulsoup4 `
     python .\align-lyrics.py C:\Music\song.flac --genius-path /Artist-song-lyrics `
     --track-id $trackId --duration-ms $durationMs `
     --model-dir C:\Models\lyrics-aligner --output-dir .\timing
   ```

4. Keep the generated file in `timing` next to `relay.mjs`. Reopen the lyrics panel to load the file. If Genius changes the lyrics, the extension keeps timestamps only for lines that still match. The file must match the Spotify track and at least 80% of the lyric lines.

## Remove the extension

Close the relay terminal. In PowerShell, set `$spicetify` as shown in the install steps. Run:

```powershell
& $spicetify config extensions genius-lyrics.js-
& $spicetify apply
```

## License

The code is available under the [MIT License](LICENSE). This repository does not include song lyrics, recordings, model files, or generated timestamp files.
