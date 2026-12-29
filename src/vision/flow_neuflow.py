"""CPU inference for the original NeuFlow v2 mixed checkpoint.

Network and parameters by Zhiyong Zhang, Aniket Gupta, Huaizu Jiang and
Hanumant Singh, https://github.com/neufieldrobotics/NeuFlow_v2/tree/204b5e3744461d90303b9ff82caa7a1bb56a2ca2
(Apache-2.0). Cue evaluates the state dictionary with torch functional ops.
Both directions share the encoder and cross-attention. Matching, context,
correlation lookup, recurrent updates and upsampling remain directional.
"""
from hashlib import sha256
import io
import math
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

from common import VisionFailure


class NeuFlow:
    """One model per job. Inputs are RGB uint8. Outputs are XY pixel displacements."""
    iterations = (1, 8)

    def __init__(self, path, digest):
        data = Path(path).read_bytes()
        if sha256(data).hexdigest() != digest:
            raise VisionFailure("model_changed", "NeuFlow checkpoint digest changed", str(path))
        # Use the verified bytes, not a path that can change between check and load.
        self.weights = torch.load(io.BytesIO(data), map_location="cpu", weights_only=True)["model"]
        self._shape = None
        if torch.get_num_threads() > 2:
            torch.set_num_threads(2)
        # Keep convolutions in their native CPU channels-last format. Tensor sizes
        # still use logical NCHW throughout the network.
        for name, tensor in self.weights.items():
            if tensor.ndim == 4:
                self.weights[name] = tensor.contiguous(memory_format=torch.channels_last)

    def _conv(self, x, name, stride=1, padding=1):
        return F.conv2d(x, self.weights[name + ".weight"], self.weights.get(name + ".bias"),
                        stride=stride, padding=padding)

    def _dense(self, x, name):
        return F.linear(x, self.weights[name + ".weight"], self.weights.get(name + ".bias"))

    def _norm(self, x, name):
        w = self.weights
        if x.ndim == 3:
            return F.layer_norm(x, (x.shape[-1],), w[name + ".weight"], w[name + ".bias"])
        return F.batch_norm(x, w[name + ".running_mean"], w[name + ".running_var"],
                            w[name + ".weight"], w[name + ".bias"])

    def _block(self, x, name, stride=1, padding=1):
        for index in ("1", "2"):
            x = self._conv(x, name + ".conv" + index, stride, padding)
            x = F.leaky_relu_(self._norm(x, name + ".norm" + index), 0.1)
            stride = padding = 1
        return x

    def _encode(self, images):
        two = F.avg_pool2d(images, 2)
        four = F.avg_pool2d(two, 2)
        eight = F.avg_pool2d(four, 2)
        fine = self._block(torch.cat((
            self._block(two, "backbone.block_8_1", 4, 2),
            self._block(four, "backbone.block_8_2", 2, 2),
        ), dim=1), "backbone.block_cat_8")
        coarse = self._block(torch.cat((
            self._block(eight, "backbone.block_16_1", 2, 2),
            self._block(fine, "backbone.block_8_16", 2, 2),
        ), dim=1), "backbone.block_cat_16")
        coarse = torch.cat((coarse, self.position), dim=1)
        b, c, h, w = coarse.shape
        tokens = coarse.flatten(2).transpose(1, 2)
        for layer in ("cross_attn_s16.layers.0", "cross_attn_s16.layers.1"):
            partner = tokens.flip(0)
            attention = F.scaled_dot_product_attention(
                self._dense(tokens, layer + ".q_proj"),
                self._dense(partner, layer + ".k_proj"),
                self._dense(partner, layer + ".v_proj"))
            message = self._norm(self._dense(attention, layer + ".merge"), layer + ".norm1")
            hidden = F.gelu(self._dense(torch.cat((tokens, message), dim=-1), layer + ".mlp.0"))
            tokens = tokens + self._norm(self._dense(hidden, layer + ".mlp.2"), layer + ".norm2")
        coarse = self._norm(tokens.transpose(1, 2).reshape(b, c, h, w), "cross_attn_s16.norm")
        return coarse, fine

    def _merge(self, fine, coarse, name):
        both = torch.cat((fine, F.interpolate(coarse, scale_factor=2, mode="nearest")), dim=1)
        x = F.gelu(self._conv(both, name + ".0"))
        return self._norm(self._conv(x, name + ".2"), name + ".3")

    @staticmethod
    def _coordinates(h, w):
        y, x = torch.meshgrid(torch.arange(h, dtype=torch.float32),
                               torch.arange(w, dtype=torch.float32), indexing="ij")
        return torch.stack((x, y), dim=-1)

    def _prepare_grid(self, height, width):
        if self._shape == (height, width):
            return
        if height % 16 or width % 16 or min(height, width) < 32:
            raise VisionFailure("flow_extent", "NeuFlow requires at least 32 pixels per side and multiples of 16")
        self.coarse = self._coordinates(height // 16, width // 16)
        self.fine = self._coordinates(height // 8, width // 8)
        # The trained backbone receives Y,X positional channels, while the
        # correlation queries and optical displacements are X,Y.
        yx = self.coarse.flip(-1) - torch.tensor([height / 32, width / 32])
        self.position = yx.permute(2, 0, 1).expand(2, -1, -1, -1)
        self.window = self._coordinates(9, 9).flip(-1) - 4
        self._shape = (height, width)

    def _refine(self, features, context, coords, name, iterations, flow=None):
        batch, channels, h, w = features.shape
        vectors = features.flatten(2).transpose(1, 2)
        partner = vectors.flip(0)
        if flow is None:
            matches = F.scaled_dot_product_attention(
                vectors, partner, coords.reshape(1, h*w, 2).expand(batch, -1, -1))
            flow = (matches.reshape(batch, h, w, 2) - coords).permute(0, 3, 1, 2)
        # Compute each direction's correlation with the same pair of features.
        # The two flow fields are never obtained by negating a prediction.
        corr = torch.bmm(vectors, partner.transpose(1, 2)).div_(math.sqrt(channels))
        corr = corr.reshape(batch * h * w, 1, h, w)
        state = torch.zeros_like(context)
        radius = context.new_full((batch, 1, h, w), 4)
        factor = torch.tensor([w-1, h-1], dtype=torch.float32)
        names = [name + ".conv1.conv", name + ".conv2.conv"]
        names.extend(f"{name}.conv_layers.{i}.conv" for i in range(5))
        for _ in range(iterations):
            centers = (coords + flow.permute(0, 2, 3, 1)).reshape(-1, 1, 1, 2)
            grid = (centers + self.window).mul_(2).div_(factor).sub_(1)
            local = F.grid_sample(corr, grid, align_corners=True).reshape(batch, h, w, 81)
            x = torch.cat((local.permute(0, 3, 1, 2), context, state, flow, radius), dim=1)
            x = x.contiguous(memory_format=torch.channels_last)
            for conv in names:
                x = F.leaky_relu_(self._conv(x, conv), 0.1)
            prediction = self._conv(x, name + ".conv3")
            flow = flow + prediction[:, :2]
            state = prediction[:, 2:].clamp(-4, 4)
        return flow

    def _upsample(self, images, flow):
        b, _, h, w = flow.shape
        detail = self._block(images, "conv_s8", 8, 0)
        x = torch.cat((flow, detail), dim=1)
        for i in (1, 2):
            x = F.relu_(self._conv(x, f"upsample_s8.conv{i}"))
        mask = self._conv(x, "upsample_s8.conv3", padding=0)
        mask = mask.reshape(b, 1, 9, 8, 8, h, w).softmax(dim=2)
        neighbors = F.unfold(flow, 3, padding=1).reshape(b, 2, 9, 1, 1, h, w)
        xy = (neighbors * mask).sum(dim=2).mul_(8)
        return xy.permute(0, 4, 2, 5, 3, 1).reshape(b, h*8, w*8, 2)

    @torch.inference_mode()
    def predict(self, first, second):
        height, width = first.shape[:2]
        self._prepare_grid(height, width)
        # The reference checkpoint is evaluated on OpenCV BGR values / 255.
        bgr = np.stack((first[:, :, ::-1], second[:, :, ::-1]))
        images = torch.from_numpy(bgr).permute(0, 3, 1, 2).float().div_(255)
        coarse, fine = self._encode(images)
        c16, f16 = coarse.split((64, 128), dim=1)
        c8, f8 = fine.split((64, 128), dim=1)
        c16 = c16.relu()
        delta = self._refine(f16, c16, self.coarse, "refine_s16", self.iterations[0])
        initial = F.interpolate(delta, scale_factor=2, mode="nearest").mul_(2)
        f8 = self._merge(f8, f16, "merge_s8")
        c8 = self._merge(c8.relu(), c16, "context_merge_s8")
        refined = self._refine(f8, c8, self.fine, "refine_s8", self.iterations[1], initial)
        result = self._upsample(images, refined).numpy()
        return result[0], result[1]
