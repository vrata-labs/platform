# Control Plane

## Current baseline

- The operator console at `/control-plane` requires operator credentials. It can list templates and rooms, create rooms, upload assets, manage invitations, and enable or disable rooms. Deployments can persist their data in PostgreSQL.
- When creating a room, choose who can see its visitor page. Opening or copying the room link in the console points to `/rooms/{roomId}/about`. The API still returns a direct entry link as `roomLink`, alongside `aboutUrl`; existing invitations still open direct entry.

## Current limitations

- Room owners and delegated administrators manage their own space from `/rooms/{roomId}/admin`. Operator credentials do not open that room admin panel.
