---
name: show-work
description: Puts finished work on a public project timeline as pictures, designs, or commits, after a privacy check. Use after building something people can see, when asked to show, screenshot, or post work, or to fill in a timeline that looks thin.
license: MIT
metadata:
  version: "1.0.0"
  homepage: https://zack.md/skills/show-work/SKILL.md
  date: "2026-12-24"
---

# Show work

Turn finished work into something a stranger can look at. One entry is a title, a project, a time, and one or two pictures.

## When to suggest it

Offer once, in one line, when you finish something people can see: a new screen, a redesign, a chart, a logo, or an app doing something new. Skip bug fixes that look the same before and after.

## Find what's worth showing

1. Look in the project first. Public readmes, marketing pages, and docs often hold finished screenshots.
2. If there's nothing, run the real app and take a picture. Use sample data, never a real account.
3. Prefer a picture that explains itself. A whole screen beats a cropped button.
4. Take light and dark versions when the app has both.

Never mock up a screen that doesn't exist, and never invent numbers, posts, or likes.

## Check it before anyone sees it

Open every picture at full size and look for:

- Names, faces, email addresses, phone numbers, and street addresses of real people.
- Keys, tokens, internal addresses, and private file paths.
- Code or messages from a private repository.
- Open tabs, notifications, and bookmarks around the edge.

Sample data is fine when it's plainly made up. If you can't tell, leave the picture out and ask.

## Make the pictures

- Crop to 8 by 5, 1280 by 800, and save as WebP.
- Put a hash of the content in the file name, so a changed picture gets a new address.
- Keep each one under about 150 KB.

## Write the entry

One Markdown file per entry, named by date and subject, with only front matter:

```yaml
---
title: Charts for the metadata page
project: Project name
at: "2026-01-31T18:30:00-06:00"
images:
  - src: /img/timeline/charts-light.1a2b3c4d.webp
    dark: /img/timeline/charts-dark.5e6f7a8b.webp
    alt: Weekly commits and pull requests as small charts
---
```

- The title says what it is in plain words.
- The time is when the work was done, not when you posted it. Take it from the commit.
- One or two pictures. If you have five, pick two.
- The alt text describes the picture for someone who can't see it.

## Designs and documents

A design in a private link can't be opened by anyone else. Say so, ask the owner to share it, and use a picture of it until they do. Don't change who can see it yourself.

## Finish

Build the site, look at the entry on a computer and a phone, in light and dark, and open the picture at full size. Then say what you added and what you left out.
