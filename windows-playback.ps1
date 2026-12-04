$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$mediaType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
$asyncMethod = [WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
$managerTask = $asyncMethod.MakeGenericMethod($managerType)
$mediaTask = $asyncMethod.MakeGenericMethod($mediaType)
$seekTask = $asyncMethod.MakeGenericMethod([bool])
$manager = $managerTask.Invoke($null, @($managerType::RequestAsync())).GetAwaiter().GetResult()

while ($null -ne ($line = [Console]::ReadLine())) {
    $request = $line | ConvertFrom-Json
    $reply = @{ id = $request.id; state = $null }
    try {
        $session = $manager.GetSessions() | Where-Object { $_.SourceAppUserModelId -match '^Spotify(?:(?:\.exe)?$|AB\.SpotifyMusic_)' } | Select-Object -First 1
        if ($session) {
            $media = $mediaTask.Invoke($null, @($session.TryGetMediaPropertiesAsync())).GetAwaiter().GetResult()
            $timeline = $session.GetTimelineProperties()
            $playback = $session.GetPlaybackInfo()
            if ($media.Title -and $media.Artist -and $playback.PlaybackStatus -in @('Playing', 'Paused')) {
                $key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$($media.Title)`n$($media.Artist)`n$($media.AlbumTitle)"))
                $state = @{
                    key = $key; title = $media.Title; artist = $media.Artist
                    duration = [long]$timeline.EndTime.TotalMilliseconds
                    position = [long]$timeline.Position.TotalMilliseconds
                    updatedAt = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
                    playing = $playback.PlaybackStatus -eq 'Playing'
                    seekable = $playback.Controls.IsPlaybackPositionEnabled
                    rate = $playback.PlaybackRate
                }
                if ($request.action -eq 'seek' -and $request.key -ceq $key -and $state.seekable -and
                    $request.position -ge $timeline.MinSeekTime.TotalMilliseconds -and
                    $request.position -le $timeline.MaxSeekTime.TotalMilliseconds) {
                    $ticks = [long]$request.position * [TimeSpan]::TicksPerMillisecond
                    $reply.seeked = $seekTask.Invoke($null, @($session.TryChangePlaybackPositionAsync($ticks))).GetAwaiter().GetResult()
                }
                $reply.state = $state
            }
        }
    } catch {
        $reply.error = $true
    }
    [Console]::WriteLine(($reply | ConvertTo-Json -Compress))
}
