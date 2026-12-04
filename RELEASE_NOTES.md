# Release notes

## Unreleased

### Statistics

- When a selection is too large, choose a shorter period or one test target. A brief capacity limit retries at most twice, where the server allows it. Changing the range, target or instance cancels superseded reads.
- Selected nodes now show the same capacity feedback as the local instance. If full-resolution statistics cannot load, the chart keeps its summarized data and shows an error. You can retry a temporary comparison failure without changing filters.
- Up to four statistics calculations can share a 32 MiB accounting budget. Up to four more can wait in order for at most 500 ms before returning a busy response. The allowance includes allocated column capacity, overlapping typed arrays during growth and retained strings, across comparison periods and targets. It is not a process-memory cap: database pages, responses, object overhead and memory not yet collected can use additional memory.
- Target comparisons use one grouped count per period to size their columns before fetching the data. If the data changes between the count and the paged read, any growth is still charged to the same allowance.
