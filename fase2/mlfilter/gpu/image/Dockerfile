# Training image for mlfilter GPU jobs on Vertex AI (PyTorch 2.9.1, CUDA 12.6: runs on T4 and L4).
FROM pytorch/pytorch:2.9.1-cuda12.6-cudnn9-runtime
RUN pip install --no-cache-dir "numpy>=2.3" "scikit-learn>=1.7" "scipy>=1.15" "pyarrow>=21" pyyaml sortedcontainers==2.4.0 \
 && python -c "import torch,numpy,sklearn,scipy,pyarrow,yaml;print(torch.__version__,torch.version.cuda,numpy.__version__,sklearn.__version__)"
WORKDIR /workspace
