# pi-background

pi-background lets Pi keep working while a long command runs: a test suite, a build, a dev server. You can watch the output, and Pi is told when the command ends.

![The background jobs screen: three jobs, two still running, and the output of the selected test run](docs/images/jobs.png)

## What you can do with it

- **Stop waiting on slow commands.** On macOS and Linux, a command that runs past its time limit (two minutes unless Pi sets another) is not killed. It moves to the background as a *job*, a command that runs on its own.
- **Ask for a background run.** Pi can start a job at once and carry on with other work.
- **Watch and cancel.** One screen lists the jobs, follows their output and stops any of them.
- **Keep the output.** Each job writes to a log file in your project, under `.pi/tasks/`.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-background
```

Then turn on Pi's code mode, which Pi uses to reach the background tools. Code mode lets the model call tools from short scripts, and it is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## First job

Open Pi in a project and ask:

```text
Run the tests in the background and tell me when they finish
```

Type `/bg` to see the job while it runs.

## Commands and keys

| Type or press | What it does |
| --- | --- |
| `/bg`, `ctrl+shift+j` or `ctrl+shift+k` | Open the jobs screen |
| `j`, `k` or arrow keys | Choose a job |
| Page Up, Page Down | Scroll the output |
| `G` | Jump back to the newest output |
| `x` | Cancel the selected job |

## Settings

To change the default of two minutes, put this in `~/.pi/agent/pi-background.json`, with a number of seconds, and restart Pi:

```json
{ "bashTimeout": 300 }
```

## Good to know

- **Jobs act with your permissions**, like any command Pi runs.
- **Jobs end with the session.** Closing Pi or switching sessions stops them.
- **Results stay on their branch.** After `/tree` to a point before a job was started, its result waits until you return.
- **Windows** keeps Pi's usual handling of slow commands.

Every tool option, the limits and how workers use jobs are in the [reference](docs/reference.md).
