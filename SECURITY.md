# Security

Please report vulnerabilities privately, not in a public issue:
use **Security → Report a vulnerability** on this repository
(GitHub private vulnerability reporting).

Especially relevant here: anything that lets a card result be accepted from
the wrong sender or chat, be replayed, or be attributed to a card the agent
didn't send; anything that lets someone in one conversation change, void or
learn about a card in another; and anything in a card payload that the agent or plugin acts on
as an instruction.

Don't include real phone numbers, email handles, chat ids or message text in
a report. Synthetic examples are enough.
