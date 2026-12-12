// T5 Code: the training script T5 writes next to the training venv and runs once per job. It
// reads one JSON config, trains with TRL, and prints "T5PROGRESS {step,total,loss}" lines.
export const TRAIN_SCRIPT = String.raw`
import json, os, sys

config = json.load(open(sys.argv[1], encoding="utf-8"))
method = config["method"]
base = config["baseModel"]
out = config["outputDir"]
data_path = config["datasetPath"]

import torch
from datasets import load_dataset
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig, TrainerCallback
from peft import LoraConfig, prepare_model_for_kbit_training

print(f"T5: {method} on {base}, data {data_path}", flush=True)
cuda = torch.cuda.is_available()
dtype = torch.bfloat16 if cuda and torch.cuda.is_bf16_supported() else (torch.float16 if cuda else torch.float32)
print(f"T5: device {'cuda ' + torch.cuda.get_device_name(0) if cuda else 'cpu'}, dtype {dtype}", flush=True)

ext = os.path.splitext(data_path)[1].lower()
kind = {".jsonl": "json", ".json": "json", ".csv": "csv", ".txt": "text"}.get(ext, "json")
dataset = load_dataset(kind, data_files=data_path, split="train")
print(f"T5: {len(dataset)} examples, columns {dataset.column_names}", flush=True)

tokenizer = AutoTokenizer.from_pretrained(base)
if tokenizer.pad_token is None:
    tokenizer.pad_token = tokenizer.eos_token

quantize = method == "qlora"
model_kwargs = {"torch_dtype": dtype}
if cuda:
    model_kwargs["device_map"] = "auto"
if quantize:
    model_kwargs["quantization_config"] = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=dtype,
        bnb_4bit_use_double_quant=True,
    )
model = AutoModelForCausalLM.from_pretrained(base, **model_kwargs)
if quantize:
    model = prepare_model_for_kbit_training(model)

# Full fine-tuning for sft and cpt; every other method trains a LoRA adapter.
peft_config = None
if method not in ("sft", "cpt"):
    rank = int(config["loraRank"])
    peft_config = LoraConfig(
        r=rank, lora_alpha=rank * 2, lora_dropout=0.05,
        target_modules="all-linear", task_type="CAUSAL_LM",
    )

class Progress(TrainerCallback):
    def on_log(self, args, state, control, logs=None, **kwargs):
        loss = (logs or {}).get("loss")
        print("T5PROGRESS " + json.dumps({"step": state.global_step, "total": state.max_steps, "loss": loss}), flush=True)

common = dict(
    output_dir=out,
    num_train_epochs=float(config["epochs"]),
    learning_rate=float(config["learningRate"]),
    per_device_train_batch_size=int(config["batchSize"]),
    gradient_accumulation_steps=max(1, 8 // int(config["batchSize"])),
    logging_steps=1,
    save_strategy="epoch",
    save_total_limit=1,
    report_to="none",
    bf16=dtype == torch.bfloat16,
    fp16=dtype == torch.float16,
    gradient_checkpointing=True,
)

max_len = int(config["maxSeqLength"])

if method in ("sft", "lora", "qlora", "cpt"):
    from trl import SFTConfig, SFTTrainer
    args = SFTConfig(max_length=max_len, packing=method == "cpt", **common)
    trainer = SFTTrainer(model=model, args=args, train_dataset=dataset, processing_class=tokenizer, peft_config=peft_config)
elif method == "dpo":
    from trl import DPOConfig, DPOTrainer
    args = DPOConfig(max_length=max_len, beta=0.1, **common)
    trainer = DPOTrainer(model=model, args=args, train_dataset=dataset, processing_class=tokenizer, peft_config=peft_config)
elif method == "orpo":
    from trl import ORPOConfig, ORPOTrainer
    args = ORPOConfig(max_length=max_len, beta=0.1, **common)
    trainer = ORPOTrainer(model=model, args=args, train_dataset=dataset, processing_class=tokenizer, peft_config=peft_config)
elif method == "kto":
    from trl import KTOConfig, KTOTrainer
    args = KTOConfig(max_length=max_len, **common)
    trainer = KTOTrainer(model=model, args=args, train_dataset=dataset, processing_class=tokenizer, peft_config=peft_config)
elif method == "grpo":
    from trl import GRPOConfig, GRPOTrainer
    import re

    def text_of(completion):
        if isinstance(completion, list):
            return " ".join(part.get("content", "") for part in completion if isinstance(part, dict))
        return str(completion)

    # Verifiable reward: 1 when the completion contains the expected answer.
    def answer_reward(completions, answer=None, **kwargs):
        if answer is None:
            return [0.0 for _ in completions]
        return [1.0 if str(a).strip() and str(a).strip().lower() in text_of(c).lower() else 0.0 for c, a in zip(completions, answer)]

    # Small bonus for a clear final line, so answers can be checked.
    def format_reward(completions, **kwargs):
        return [0.2 if re.search(r"(answer|antwort)\s*[:=]", text_of(c), re.I) else 0.0 for c in completions]

    common["per_device_train_batch_size"] = max(4, int(config["batchSize"]))
    args = GRPOConfig(max_completion_length=min(512, max_len), num_generations=4, **common)
    trainer = GRPOTrainer(model=model, reward_funcs=[answer_reward, format_reward], args=args, train_dataset=dataset, processing_class=tokenizer, peft_config=peft_config)
else:
    raise SystemExit(f"unknown method {method}")

trainer.add_callback(Progress())
trainer.train()
trainer.save_model(out)
tokenizer.save_pretrained(out)

if peft_config is not None and not quantize:
    try:
        merged = trainer.model.merge_and_unload()
        merged.save_pretrained(os.path.join(out, "merged"))
        tokenizer.save_pretrained(os.path.join(out, "merged"))
        print("T5: merged model saved in " + os.path.join(out, "merged"), flush=True)
    except Exception as error:
        print(f"T5: could not merge the adapter: {error}", flush=True)

print("T5: done, saved in " + out, flush=True)
`;
