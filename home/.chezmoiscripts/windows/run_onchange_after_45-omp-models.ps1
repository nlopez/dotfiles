# Point omp (oh-my-pi, from scoop) at the local models. omp discovers the
# local servers itself, with no models.yml: Ollama at 127.0.0.1:11434 and
# llama-server at 127.0.0.1:8080. This sets only which model it starts on.
#
# The default is llama.cpp, not Ollama: Ollama can't convert the Qwen4 GGUF's
# chat template, so it reports no tool support, and `llama-server --jinja`
# uses the template as is. Start the server with the alias the roles name.
# Each build in the repo is file 1 of 2; file 2 is the shared n-gram table in
# ngram/, which plain `-hf` picks up on its own and can't load, so name the
# build with -hff and pass the table with --ple:
#   llama-server -hf ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF `
#     -hff Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf `
#     --ple <path to ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf> `
#     --jinja -c 32768 -ngl 99 --alias qwen4-35b-a3b --port 8080
#
# Runs again only when this file changes, so /model choices in omp persist
# until then. `omp config set` keeps the other keys in ~/.omp/agent/config.yml.

$omp = Get-Command omp -ErrorAction SilentlyContinue
if (-not $omp) {
  'omp-models: omp is not installed yet; skipping'
  exit 0
}

$roles = '{\"default\":\"llama.cpp/qwen4-35b-a3b\",\"smol\":\"llama.cpp/qwen4-35b-a3b\"}'
& $omp.Source config set modelRoles $roles
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
