# Déjà Bug

**Checks your code against what your team promised, what it usually does, and what it already fixed.**

> **Status: being built** for the WeMakeDevs Night Shift hackathon (17 to 23 December 2026).
> There are no results yet. This page will show only numbers from real runs.

## The idea

| Detector | The clue | Needs past bugs? |
|---|---|---|
| **Promise** | A merged PR says it does something. Does it? | No |
| **Odd One Out** | Most places follow a rule and one doesn't | No |
| **Repeat** | A mistake was fixed once. Where else is it? | One past fix |

A suspect counts as a bug only when a new test fails three times out of three for the predicted
reason, and a matching control test passes.

## How it is being built
- **[Tirion](https://www.tirioncode.com)** writes the code of this project and every fix.
- **[Omega](https://github.com/future-agi/omega)** runs the agents, saves progress and recovers after a crash.
- **SonarQube Cloud** must pass before a fix is merged.

The first target is a fork of [Mealie](https://github.com/mealie-recipes/mealie), an open-source recipe app.

## Other AI tools used
Tirion is the main tool and writes the project code. Claude and Claude Code were used for research,
planning, feasibility checks and the first setup documents. Details: [docs/BUILT_WITH.md](docs/BUILT_WITH.md).

## Licence
[Apache-2.0](LICENSE)
