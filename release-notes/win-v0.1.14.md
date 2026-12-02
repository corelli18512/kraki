# Kraki for Windows 0.1.14

- **Starts faster**: Kraki for Windows now signs in with this PC's own device key, which the relay can check on its own, instead of the built-in Kraki's GitHub sign-in every time. If the built-in Kraki signed in again or switched accounts, or the quick sign-in doesn't work, Kraki quietly uses the full sign-in as before.
- While This PC's built-in Kraki is starting, its sessions show only a spinning dot before the machine name; the **starting** tag next to the title is gone. The **offline** tag stays.
- This PC's sessions no longer turn amber (connecting) when the relay restarts.
- After you answer an agent's question, the step it ran before asking no longer flashes under your answer.
- Performance data is sent in fewer, larger batches.
- Built-in Kraki stays at 0.39.1.
