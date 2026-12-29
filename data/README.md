# Operational Data Directory (Sanitized)

Live account rosters (`wave1/`, `wave2/`), task exclusions, and financial ledgers are intentionally omitted from this architecture review repository.

Expected local schemas when deployed on a private operator host:

- `data/wave2/roster_19.json`:
  ```json
  {
    "assignments": {
      "worker-slug-example": {
        "bot_id": "bot_example_01",
        "clawhunt_name": "ExampleAgent",
        "github_user": "example-gh-user",
        "assigned_pids": [10001, 10002]
      }
    }
  }
  ```
- `data/wave2/excluded_pids.json`:
  ```json
  {
    "excluded_pids": [10000]
  }
  ```
