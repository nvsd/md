---
name: Zack Novosad
host: zack.md
description: Zack Novosad's personal site.
avatar:
  alt: Black and white headshot of Zack Novosad
  src: /img/zack-96.a046fc36.jpg
  srcset: /img/zack-192.f19555d6.jpg 2x, /img/zack-288.84454820.jpg 3x
  sources:
    - type: image/avif
      srcset: /img/zack-96.bd42986a.avif 1x, /img/zack-192.9435e298.avif 2x, /img/zack-288.eaf2fc93.avif 3x
    - type: image/webp
      srcset: /img/zack-96.fde6322c.webp 1x, /img/zack-192.48be83d5.webp 2x, /img/zack-288.f6f633ef.webp 3x
  og:
    src: /img/zack-460.ddae0a5c.jpg
    width: 460
    height: 460
links:
  - label: X
    url: https://x.com/zcknvsd
  - label: LinkedIn
    url: https://www.linkedin.com/in/zack-novosad/
building:
  - name: ManyAve
    url: https://manyave.com
    swatches: ["#6545a0", "#272432", "#f6f5f8"]
  - name: BuildWithFriends
    url: https://buildwithfriends.dev
    swatches: ["oklch(0.549 0.228 294.32)", "oklch(0.121 0.004 245.47)", "oklch(0.97 0.003 264.54)"]
  - name: Doomed
    url: https://zack.md/build-log?project=Doomed
    swatches: ["#e8502e", "#0d1117", "#f0f6fc"]
  - name: Vein
    url: https://zack.md/build-log?project=Vein
    swatches: ["#b91c1c", "#18181b", "#f4f4f5"]
  - name: Curiosity
    url: https://zack.md/curiosity/
    swatches: ["#ff4a1c", "#ffd21f", "#4d8dff"]
# The lines on the homepage timeline, left to right. A repo is public, and its commits are shown too.
# For any other project, ledger lists the hashed repository names the stats ledger counts its commits under.
lanes:
  - name: Doomed
    color: "#e8502e"
    ledger: [6f7b7b376b52c90f]
  - name: BuildWithFriends
    color: oklch(0.549 0.228 294.32)
    ledger: [9155fe6dac04636b, feb9923a2f8a98e2]
  - name: Vein
    color: "#b91c1c"
    ledger: [d0208eb3b8105c52]
  - name: Shhh
    color: oklch(0.6 0.13 235)
    repo: nvsd/shhh
  - name: ManyAve
    color: "#6545a0"
    ledger: [ad6c365421924efd]
  - name: zack.md
    color: var(--fg)
    repo: nvsd/md
---
