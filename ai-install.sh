#!/bin/bash
# Installs All-In-One (music structure, for the analysis accuracy mode) into ~/mixet-ai, CPU only.
# Run once on the server: bash ~/audio-cloud/ai-install.sh   (takes 10-20 minutes; NATTEN is compiled)
set -ex
UV=${UV:-$HOME/.local/bin/uv}
$UV venv $HOME/mixet-ai --python 3.11
PY=$HOME/mixet-ai/bin/python
$UV pip install --python $PY torch==2.2.2 torchaudio==2.2.2 --index-url https://download.pytorch.org/whl/cpu
$UV pip install --python $PY "numpy<2" cython cmake ninja wheel setuptools packaging
# Compiled with 4 jobs: more can run the server out of memory.
MAX_JOBS=4 $UV pip install --python $PY --no-build-isolation natten==0.15.1
$UV pip install --python $PY --no-build-isolation git+https://github.com/CPJKU/madmom
$UV pip install --python $PY allin1 "numpy<2"
$PY -c "import allin1, natten, madmom, torch; print('All-In-One OK', torch.__version__, natten.__version__)"
