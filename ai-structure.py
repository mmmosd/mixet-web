"""Music structure of one track for mixet's accuracy mode, with All-In-One (Taejun Kim and Juhan Nam,
"All-In-One Metrical and Functional Structure Analysis with Neighborhood Attentions on Demixed Audio",
WASPAA 2023; github.com/mir-aidj/all-in-one, MIT licence): the track is split into its stems (Demucs), and
a network trained on the Harmonix Set finds the beats, downbeats and the sections with their function
(intro, verse, chorus, bridge, inst, solo, break, outro).

Usage: python ai-structure.py <audio file>   (run with the mixet-ai environment's Python)
Prints one JSON object: {"bpm", "beats", "downbeats", "segments": [{"start", "end", "label"}]}.
"""
import json
import os
import sys
import tempfile


def main():
    path = sys.argv[1]
    threads = int(os.environ.get('MIXET_AI_THREADS', '8'))
    # One of the eight Harmonix folds: about eight times faster on a CPU than the ensemble of all of them.
    model = os.environ.get('MIXET_AI_MODEL', 'harmonix-fold0')
    import torch
    torch.set_num_threads(threads)
    import allin1
    with tempfile.TemporaryDirectory(prefix='mixet-ai-') as work:
        result = allin1.analyze(
            path, model=model, device='cpu', multiprocess=False, keep_byproducts=False,
            demix_dir=os.path.join(work, 'demix'), spec_dir=os.path.join(work, 'spec'))
    segments = [{'start': float(s.start), 'end': float(s.end), 'label': str(s.label)} for s in result.segments]
    print(json.dumps({
        'bpm': float(result.bpm) if result.bpm else None,
        'beats': [float(t) for t in result.beats],
        'downbeats': [float(t) for t in result.downbeats],
        'segments': segments,
    }))


if __name__ == '__main__':
    main()
