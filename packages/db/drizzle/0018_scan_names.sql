-- Up to 0.8.0, images that arrived together were all queued under the first
-- one's name. A pull or "Scan now" could take such a scan over and keep it.
-- Nothing here tells a wrong name from a right one, so these are all cleared:
-- the scanner takes them from the image's own tags the first time it reaches
-- the host. Results and acceptances never went by this name.
UPDATE `scans` SET `image_ref` = NULL WHERE `trigger` IN ('event', 'pull', 'manual');
