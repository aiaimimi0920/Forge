def peak(values):
    return max((abs(a - b) for a, b in zip(values, values[1:])), default=0)
