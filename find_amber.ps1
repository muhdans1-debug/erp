Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap('C:\Users\ACER\.gemini\antigravity\brain\1241dc0c-7408-4fd9-a703-c7c0d9706ebf\sunmi_add_product_real_modal.png')
for ($x = 1000; $x -lt 1120; $x += 5) {
  for ($y = 65; $y -lt 125; $y += 5) {
    $c = $bmp.GetPixel($x, $y)
    if ($c.R -gt 200 -and $c.G -gt 150) {
      # Amber/Yellow
      Write-Host "Btn at $x, $y : R=$($c.R) G=$($c.G) B=$($c.B)"
    }
  }
}
$bmp.Dispose()

