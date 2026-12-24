---
name: Attached files
description: Before working through a long or structured file attached to a message (a spreadsheet, CSV, slides, a long PDF or Word document), comparing files, or taking numbers out of one.
---
An attached file is not in the library. The message carries its beginning; skaz_read_file gives the rest (offset, at most 16,000 characters a call) and finds exact words (find).

Find your way
- Marks inside the text tell where you are: [Page N], [Slide N], [Sheet “name”]. Use them when you name a place to the user. Never cite an attached file with a library marker.
- A question about one thing: search with find first, in the file's own language and with a short word stem, then read around each offset. No match is not proof of absence: try another form or a synonym.
- A question about the whole file (summary, all items, every row, a comparison): read to the end, following next_offset until it is null. If you stop earlier, say what you did not read.
- Several files: read each one before comparing. Say which file each statement comes from.

Tables
- A sheet comes as rows: the row number, then its cells separated by tabs. The first rows usually hold the headers; check for merged headers, units, subtotals and hidden second tables before counting.
- Count, sum, filter and group with skaz_calculate, never in your head. Put the rows you need into the code yourself, it cannot open files. Check the number of rows you copied and keep total rows out of the sum.
- Numbers can be written with spaces, commas, a currency or %. Dates can be day-first. State how you read them when it changes the result. Report empty and unreadable cells instead of guessing them.

Slides, scans and pictures
- Slide text has no pictures, notes or layout. Say so when the answer depends on them.
- A scanned file arrives as pictures of its first pages. Read them yourself; if you cannot see them, skaz_read_file recognizes the words, with possible mistakes in names and numbers.

You can read these files and answer in the chat. You cannot create or change a file: when the user asks for one, give the content in the answer in a form that is easy to copy and say that the file itself is not made.
