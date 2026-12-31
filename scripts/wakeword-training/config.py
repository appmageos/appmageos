#!/usr/bin/env python3
"""Writes the microWakeWord training YAML. usage: config.py <out.yaml> <work_dir> <train_dir>"""
import os
import sys

import yaml

out, work, train_dir = sys.argv[1:4]
f = f"{work}/features"


def feature(name, weight, truth, strategy):
    return {"features_dir": f"{f}/{name}", "sampling_weight": weight, "penalty_weight": 1.0, "truth": truth,
            "truncation_strategy": strategy, "type": "mmap"}


config = {
    "window_step_ms": 10,
    "train_dir": train_dir,
    # The confusable phrases sit exactly where the wake word would, so the model needs the whole phrase.
    "features": [feature("positive", 2.0, True, "truncate_start"), feature("confusable", 4.0, False, "truncate_start"),
                 feature("speech", 10.0, False, "random"), feature("no_speech", 4.0, False, "random")],
    "training_steps": [int(s) for s in os.environ.get("TRAIN_STEPS", "20000,10000,10000").split(",")],
    "positive_class_weight": [1, 1, 1],
    "negative_class_weight": [15, 25, 35],
    "learning_rates": [0.001, 0.0005, 0.0001],
    "batch_size": 128,
    "time_mask_max_size": [5, 5, 3],
    "time_mask_count": [2, 2, 2],
    "freq_mask_max_size": [5, 5, 3],
    "freq_mask_count": [2, 2, 2],
    "eval_step_interval": int(os.environ.get("EVAL_EVERY", "1000")),
    "clip_duration_ms": 1500,
    "target_minimization": 0.5,
    "minimization_metric": "ambient_false_positives_per_hour",
    "maximization_metric": "average_viable_recall",
}
if os.path.isdir(f"{f}/hard"):
    config["features"].append(feature("hard", 3.0, False, "truncate_start"))
with open(out, "w") as handle:
    yaml.dump(config, handle)
