-- Ticket Links: opens ticketboard://t/PIX-1 links in the installed Ticket board app.
on open location theURL
	do shell script quoted form of (POSIX path of (path to me)) & "Contents/Resources/open-ticket.sh " & quoted form of theURL
end open location

on run
	-- Opened by double-click: just bring up the board.
	do shell script quoted form of (POSIX path of (path to me)) & "Contents/Resources/open-ticket.sh ''"
end run
